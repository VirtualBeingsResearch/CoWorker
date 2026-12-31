import type { PluginHostContext } from '@coworker/plugin-sdk'
import { WEB_API_SERVICE, usePluginI18n } from '@coworker/web-contracts'
import { Button, EmptyState, Field, Input, Tag, Select, useToast } from '@coworker/ui/primitives'
import { CopyButton, Dialog, Drawer, useConfirm } from '@coworker/ui/patterns'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import styles from './service-host.module.css'

type Service = {
  spec: { slug: string; name: string; mode: string; access: string; enabled: boolean }
  status: string
  port: number | null
  pid: number | null
  error: string | null
  urls: string[]
}
type Overview = { config: Record<string, unknown>; services: Service[]; runningProcesses: number }

export default function ServicesPage({ ctx }: { readonly ctx: PluginHostContext }) {
  const { t } = usePluginI18n(ctx, 'builtin:service-host')
  const api = useMemo(() => ctx.services.require(WEB_API_SERVICE), [ctx])
  const toast = useToast()
  const requestConfirm = useConfirm()
  const tRef = useRef(t)
  tRef.current = t
  const [loading, setLoading] = useState(true)
  const [overview, setOverview] = useState<Overview | null>(null)
  const [logs, setLogs] = useState<{ slug: string; text: string } | null>(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [creating, setCreating] = useState(false)
  const [draft, setDraft] = useState({
    slug: '',
    name: '',
    mode: 'static',
    access: 'authenticated',
    rootDir: '',
    targetUrl: '',
  })
  const reload = useCallback(async () => {
    try {
      setOverview(await api.request<Overview>('/api/admin/service-host/overview'))
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : tRef.current('notice.failed'))
    } finally {
      setLoading(false)
    }
  }, [api])
  useEffect(() => {
    void reload()
  }, [reload])
  const act = async (slug: string, action: string, request: () => Promise<unknown>) => {
    setBusy(`${slug}:${action}`)
    try {
      await request()
      await reload()
      if (action !== 'logs') toast({ message: t('notice.updated') })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t('notice.failed'))
    } finally {
      setBusy('')
    }
  }
  const rows = overview?.services ?? []
  const accessOptions = ['authenticated', 'admin', 'local_only', 'public'].map((value) => ({
    value,
    label: t(`access.${value}`),
    disabled: value === 'public' && overview?.config['allowPublicExposure'] !== true,
  }))
  return (
    <section className={styles.page} data-cw-plugin-panel="builtin:service-host">
      <header className={styles.header}>
        <div>
          <h1>{t('page.title')}</h1>
          <p>{t('page.summary')}</p>
        </div>
        <div className={styles.actions}>
          <Button variant="outline" onClick={() => setCreating((value) => !value)}>
            {creating ? t('action.close') : t('action.create')}
          </Button>
          <Button variant="outline" onClick={() => void reload()}>
            {t('action.refresh')}
          </Button>
        </div>
      </header>
      <p className={styles.meta}>{t('routing.hint')}</p>
      {overview?.config['subpathOriginPolicy'] === 'trusted' && (
        <p role="alert" className={styles.error}>
          {t('routing.trusted')}
        </p>
      )}
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      <div className={styles.summary}>
        <span>{t('summary.running', { count: overview?.runningProcesses ?? 0 })}</span>
        <span>{t('summary.total', { count: rows.length })}</span>
      </div>
      {creating && (
        <Dialog
          title={t('create.title')}
          closeLabel={t('action.close')}
          busy={Boolean(busy)}
          onDismiss={() => setCreating(false)}
        >
          <form
            className={styles.card}
            onSubmit={(event) => {
              event.preventDefault()
              void act(draft.slug, 'create', async () => {
                await api.request('/api/admin/service-host/services', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    slug: draft.slug,
                    name: draft.name,
                    mode: draft.mode,
                    access: draft.access,
                    rootDir: draft.rootDir || undefined,
                    targetUrl: draft.targetUrl || undefined,
                  }),
                })
                setCreating(false)
                setDraft({
                  slug: '',
                  name: '',
                  mode: 'static',
                  access: 'authenticated',
                  rootDir: '',
                  targetUrl: '',
                })
              })
            }}
          >
            <Field label={t('create.slug')} required>
              {(props) => (
                <Input
                  {...props}
                  value={draft.slug}
                  onChange={(event) => setDraft({ ...draft, slug: event.target.value })}
                  required
                />
              )}
            </Field>
            <Field label={t('create.name')} required>
              {(props) => (
                <Input
                  {...props}
                  value={draft.name}
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                  required
                />
              )}
            </Field>
            <Field label={t('create.mode')}>
              <Select
                aria-label={t('create.mode')}
                value={draft.mode}
                onChange={(mode) => setDraft({ ...draft, mode })}
                options={['static', 'external'].map((value) => ({
                  value,
                  label: t(`mode.${value}`),
                }))}
              />
            </Field>
            {draft.mode === 'static' ? (
              <Field label={t('create.root')} hint={t('create.root_hint')}>
                {(props) => (
                  <Input
                    {...props}
                    value={draft.rootDir}
                    onChange={(event) => setDraft({ ...draft, rootDir: event.target.value })}
                  />
                )}
              </Field>
            ) : (
              <Field label={t('create.target')} required>
                {(props) => (
                  <Input
                    {...props}
                    value={draft.targetUrl}
                    onChange={(event) => setDraft({ ...draft, targetUrl: event.target.value })}
                    required
                  />
                )}
              </Field>
            )}
            <Field label={t('create.access')}>
              <Select
                aria-label={t('create.access')}
                value={draft.access}
                onChange={(access) => setDraft({ ...draft, access })}
                options={accessOptions}
              />
            </Field>
            <div className={styles.actions}>
              <Button variant="primary" disabled={Boolean(busy)} type="submit">
                {t('action.create')}
              </Button>
              <Button variant="outline" type="button" onClick={() => setCreating(false)}>
                {t('action.close')}
              </Button>
            </div>
          </form>
        </Dialog>
      )}
      {loading ? (
        <p role="status">{t('page.loading')}</p>
      ) : rows.length === 0 && !error ? (
        <EmptyState
          message={
            <>
              <strong>{t('empty.title')}</strong>
              <p>{t('empty.description')}</p>
            </>
          }
        />
      ) : (
        <div className={styles.list}>
          {rows.map((service) => {
            const slug = service.spec.slug
            return (
              <article className={styles.card} key={slug}>
                <div className={styles.cardTop}>
                  <div>
                    <h2>{service.spec.name}</h2>
                    <code>{slug}</code>
                  </div>
                  <Tag>{t(`status.${service.status}`)}</Tag>
                </div>
                <p className={styles.meta}>
                  {t('service.mode', { mode: service.spec.mode })} ·{' '}
                  {t('service.access', { access: service.spec.access })}
                  {service.port ? ` · ${t('service.port', { port: service.port })}` : ''}
                  {service.pid ? ` · PID ${service.pid}` : ''}
                </p>
                <div className={styles.urls}>
                  {service.urls?.map((url) => (
                    <div className={styles.actions} key={url}>
                      <a href={url} target="_blank" rel="noreferrer">
                        {url}
                      </a>
                      <CopyButton
                        value={url}
                        label={t('action.copy')}
                        copiedLabel={t('action.copied')}
                        failedLabel={t('notice.failed')}
                      />
                    </div>
                  ))}
                </div>
                {service.error && <p className={styles.error}>{service.error}</p>}
                <div className={styles.actions}>
                  <label className={styles.access}>
                    {t('service.access_label')}
                    <Select
                      aria-label={t('service.access_label')}
                      value={service.spec.access}
                      disabled={Boolean(busy)}
                      onChange={(access) =>
                        void act(slug, 'access', () =>
                          api.request(`/api/admin/service-host/services/${slug}/access`, {
                            method: 'PATCH',
                            headers: { 'content-type': 'application/json' },
                            body: JSON.stringify({ access }),
                          }),
                        )
                      }
                      options={accessOptions}
                    />
                  </label>
                  {service.spec.mode !== 'managed' && !service.spec.enabled && (
                    <Button
                      variant="outline"
                      disabled={Boolean(busy)}
                      onClick={() =>
                        void act(slug, 'start', () =>
                          api.request(`/api/admin/service-host/services/${slug}/start`, {
                            method: 'POST',
                          }),
                        )
                      }
                    >
                      {t('action.start')}
                    </Button>
                  )}
                  {service.spec.mode === 'managed' && (
                    <>
                      <Button
                        variant="outline"
                        disabled={Boolean(busy)}
                        onClick={() =>
                          void act(slug, 'start', () =>
                            api.request(`/api/admin/service-host/services/${slug}/start`, {
                              method: 'POST',
                            }),
                          )
                        }
                      >
                        {t('action.start')}
                      </Button>
                      <Button
                        variant="outline"
                        disabled={Boolean(busy)}
                        onClick={() =>
                          void act(slug, 'restart', () =>
                            api.request(`/api/admin/service-host/services/${slug}/restart`, {
                              method: 'POST',
                            }),
                          )
                        }
                      >
                        {t('action.restart')}
                      </Button>
                    </>
                  )}
                  <Button
                    variant="outline"
                    disabled={Boolean(busy)}
                    onClick={() =>
                      void act(slug, 'stop', () =>
                        api.request(`/api/admin/service-host/services/${slug}/stop`, {
                          method: 'POST',
                        }),
                      )
                    }
                  >
                    {t('action.stop')}
                  </Button>
                  <Button
                    variant="outline"
                    disabled={Boolean(busy)}
                    onClick={() =>
                      void act(slug, 'logs', async () => {
                        const result = await api.request<
                          Array<{ ts: string; stream: string; line: string }>
                        >(`/api/admin/service-host/services/${slug}/logs?tail=100`)
                        setLogs({
                          slug,
                          text: result
                            .map((line) => `${line.ts} ${line.stream} ${line.line}`)
                            .join('\n'),
                        })
                      })
                    }
                  >
                    {t('action.logs')}
                  </Button>
                  <Button
                    variant="danger"
                    disabled={Boolean(busy)}
                    onClick={() =>
                      void requestConfirm({
                        title: t('delete.title'),
                        description: t('delete.description', { slug }),
                        tone: 'danger',
                        confirmLabel: t('action.delete'),
                        cancelLabel: t('action.close'),
                        onConfirm: async () => {
                          await api.request(`/api/admin/service-host/services/${slug}`, {
                            method: 'DELETE',
                          })
                          await reload()
                        },
                      })
                    }
                  >
                    {t('action.delete')}
                  </Button>
                </div>
              </article>
            )
          })}
        </div>
      )}
      {logs && (
        <Drawer
          title={t('logs.title', { slug: logs.slug })}
          closeLabel={t('action.close')}
          onDismiss={() => setLogs(null)}
        >
          <pre className={styles.logText}>{logs.text || t('logs.empty')}</pre>
        </Drawer>
      )}
    </section>
  )
}
