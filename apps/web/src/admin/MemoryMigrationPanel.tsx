/**
 * Care Station panel for unified long-term memory migration.
 *
 * The same surface covers a same-backend `mem0` re-embed and a cross-backend
 * online hot swap in either direction (`file -> mem0` and `mem0 -> file`).
 * The status endpoint reports the whole instance, so the panel stays identical
 * for the main line and every sprite; `spriteId` only adds a scope note. While a
 * migration runs the panel polls every 1.5 seconds. Cleanup always requires the
 * same typed-name confirmation as the rest of the destructive admin actions.
 */
import { useEffect, useState } from 'react'
import {
  ArrowRightLeft,
  Check,
  Database,
  FileText,
  Play,
  RefreshCw,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react'

import type {
  MemoryBackendOptionInfo,
  MemoryMigrationCleanupResult,
  MemoryMigrationMode,
  MemoryMigrationStatus,
} from '../api/types'
import { useDateTime } from '../lib/DateTimeContext'
import { useAdminI18n, type TranslateFn } from '../i18n/admin'
import { adminStyles } from './adminStyles'
import styles from './MemoryMigrationPanel.module.css'
import { createClassMapper } from '../lib/cssModules'
import { Field, Loading, Panel, api, useLoad } from './primitives'
import { Button, Input, SecretInput, Select } from '@coworker/ui/primitives'
import { ConfirmDialog } from '@coworker/ui/patterns'
import {
  backendLabelKey,
  backupKindLabelKey,
  collectionNameLabelKey,
  collectionStatusLabelKey,
  hasCleanupTargets,
  migrationPercent,
  migrationPhaseLabelKey,
  migrationSummaryLabelKey,
  migrationSummaryTone,
  otherBackendOption,
} from './memoryMigration'

const ac = createClassMapper({ ...adminStyles, ...styles })

type Feedback = { kind: 'success' | 'error'; text: string }
type StartTarget = 'reembed' | 'switch'
type EmbedderChoice = 'default' | 'local' | 'openai_compat' | 'noop'

function errorText(caught: unknown, fallback: string): string {
  return caught instanceof Error && caught.message ? caught.message : fallback
}

function formatCount(value: number | null | undefined): string {
  return Number(value || 0).toLocaleString()
}

function embedderOverride(
  choice: EmbedderChoice,
  model: string,
  baseUrl: string,
  apiKey: string,
): Record<string, string> | undefined {
  if (choice === 'default') return undefined
  const embedder: Record<string, string> = { kind: choice }
  if (choice === 'noop') return embedder
  if (model.trim()) embedder['model'] = model.trim()
  if (baseUrl.trim()) embedder['base_url'] = baseUrl.trim()
  if (apiKey.trim()) embedder['api_key'] = apiKey.trim()
  return embedder
}

function migrationModeLabel(
  t: TranslateFn,
  mode: MemoryMigrationMode | null,
  sourceBackend: string | null,
  targetBackend: string | null,
): string {
  if (mode !== 'backend_switch') return t('memory.migration_same_backend_vector_rebuild')
  return t('memory.migration_cross_backend_hot_swap', {
    source: sourceBackend ? t(backendLabelKey(sourceBackend)) : '—',
    target: targetBackend ? t(backendLabelKey(targetBackend)) : '—',
  })
}

export function MemoryMigrationPanel({
  confirmationName,
  spriteId,
}: {
  confirmationName: string
  spriteId?: string
}) {
  const { t } = useAdminI18n()
  const { formatDateTime } = useDateTime()
  const { data, error, setData } = useLoad(
    () => api<MemoryMigrationStatus>('/api/admin/memory/migration'),
    [],
  )
  const [probing, setProbing] = useState(false)
  const [starting, setStarting] = useState<StartTarget | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [cleanupOpen, setCleanupOpen] = useState(false)
  const [cleaning, setCleaning] = useState(false)
  const [cleanupError, setCleanupError] = useState('')
  const [cleanupResult, setCleanupResult] = useState<MemoryMigrationCleanupResult | null>(null)
  const [embedderKind, setEmbedderKind] = useState<EmbedderChoice>('default')
  const [embedderModel, setEmbedderModel] = useState('')
  const [embedderBaseUrl, setEmbedderBaseUrl] = useState('')
  const [embedderApiKey, setEmbedderApiKey] = useState('')

  const running = data?.job.state === 'running'

  // Poll only while the coordinator reports a live run. The effect tears down
  // the interval as soon as the status flips to completed, failed, or cancelled.
  useEffect(() => {
    if (!(data?.job.state === 'running')) return
    let active = true
    const timer = window.setInterval(() => {
      void api<MemoryMigrationStatus>('/api/admin/memory/migration')
        .then((next) => {
          if (active) setData(next)
        })
        .catch(() => undefined)
    }, 1500)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [data?.job.state, setData])

  if (!data) return <Loading error={error} />

  const summaryTone = migrationSummaryTone(data)
  const summaryLabel = t(migrationSummaryLabelKey(data))
  const percent = migrationPercent(data.job)
  const isFileBackend = data.current_backend === 'file'
  const target: MemoryBackendOptionInfo | undefined = otherBackendOption(data)
  const targetBackend = target?.backend ?? (isFileBackend ? 'mem0' : 'file')
  const cleanupTargets = hasCleanupTargets(data)

  const refreshStatus = async () => {
    const next = await api<MemoryMigrationStatus>('/api/admin/memory/migration')
    setData(next)
  }

  const probe = async () => {
    setProbing(true)
    setFeedback(null)
    try {
      const next = await api<MemoryMigrationStatus>('/api/admin/memory/migration?probe=1')
      setData(next)
      setFeedback({ kind: 'success', text: t('memory.migration_embedding_model_probe_complete') })
    } catch (caught) {
      setFeedback({
        kind: 'error',
        text: t('memory.migration_embedding_model_probe_failed', {
          error: errorText(caught, t('triggers.unknown_error')),
        }),
      })
    } finally {
      setProbing(false)
    }
  }

  const startMigration = async (
    targetKind: StartTarget,
    request: { target_backend: 'file' | 'mem0'; embedder?: Record<string, string> },
  ) => {
    setStarting(targetKind)
    setFeedback(null)
    try {
      await api('/api/admin/memory/migration/start', {
        method: 'POST',
        body: JSON.stringify(request),
      })
      await refreshStatus()
      setFeedback({ kind: 'success', text: t('memory.migration_online_migration_started') })
    } catch (caught) {
      setFeedback({
        kind: 'error',
        text: t('memory.migration_failed_to_start_migration', {
          error: errorText(caught, t('triggers.unknown_error')),
        }),
      })
    } finally {
      setStarting(null)
    }
  }

  const startReembed = () => startMigration('reembed', { target_backend: 'mem0' })

  const startSwitch = () => {
    if (!target?.available) return
    if (isFileBackend) {
      const embedder = embedderOverride(
        embedderKind,
        embedderModel,
        embedderBaseUrl,
        embedderApiKey,
      )
      return startMigration('switch', {
        target_backend: 'mem0',
        ...(embedder ? { embedder } : {}),
      })
    }
    return startMigration('switch', { target_backend: 'file' })
  }

  const cancel = async () => {
    setCancelling(true)
    setFeedback(null)
    try {
      await api('/api/admin/memory/migration/cancel', { method: 'POST' })
      await refreshStatus()
      setFeedback({ kind: 'success', text: t('memory.migration_cancellation_requested') })
    } catch (caught) {
      setFeedback({
        kind: 'error',
        text: t('memory.migration_failed_to_cancel_migration', {
          error: errorText(caught, t('triggers.unknown_error')),
        }),
      })
    } finally {
      setCancelling(false)
    }
  }

  const openCleanup = () => {
    setCleanupError('')
    setCleanupResult(null)
    setCleanupOpen(true)
  }

  const closeCleanup = () => {
    if (cleaning) return
    setCleanupOpen(false)
    setCleanupError('')
  }

  const submitCleanup = async () => {
    if (cleaning || running || !confirmationName) return
    setCleaning(true)
    setCleanupError('')
    try {
      const result = await api<MemoryMigrationCleanupResult>(
        '/api/admin/memory/migration/backups/cleanup',
        {
          method: 'POST',
          body: JSON.stringify({
            confirm_name: confirmationName,
            include_staging_leftovers: true,
          }),
        },
      )
      setCleanupResult(result)
      setCleanupOpen(false)
      await refreshStatus()
    } catch (caught) {
      setCleanupError(errorText(caught, t('runtime.request_failed')))
    } finally {
      setCleaning(false)
    }
  }

  return (
    <Panel
      title={t('memory.migration_long_term_memory_migration')}
      note={t('memory.migration_description')}
      className={ac('migration-panel')}
      action={
        <Button
          type="button"
          variant="ghost"
          onClick={() => void probe()}
          disabled={probing || running}
        >
          <RefreshCw size={14} className={ac(probing ? 'migration-spin' : undefined)} />
          {probing ? t('memory.migration_probing') : t('memory.migration_probe_and_refresh')}
        </Button>
      }
    >
      <div className={ac('migration-body')}>
        {feedback && (
          <div
            className={ac(`notice ${feedback.kind === 'error' ? 'error' : 'success'}`)}
            role={feedback.kind === 'error' ? 'alert' : 'status'}
          >
            <span>{feedback.text}</span>
          </div>
        )}

        <section className={ac('migration-overview')}>
          <header className={ac('migration-overview-head')}>
            <div>
              <span className={ac('migration-eyebrow')}>
                {t('memory.migration_current_long_term_memory_backend')}
              </span>
              <h3>
                <span className={ac(`migration-backend-pill ${data.current_backend}`)}>
                  {t(backendLabelKey(data.current_backend))}
                </span>
              </h3>
            </div>
            <span className={ac(`migration-badge ${summaryTone}`)}>
              <i aria-hidden="true" />
              {summaryLabel}
            </span>
          </header>
          <dl className={ac(`migration-facts${isFileBackend ? ' file' : ''}`)}>
            <div>
              <dt>{t('memory.migration_store')}</dt>
              <dd className={ac('migration-mono')} title={data.store_name}>
                {data.store_name || '—'}
              </dd>
            </div>
            <div>
              <dt>{t('memory.migration_current_embedding_model')}</dt>
              <dd>
                {data.current_embedder.kind}
                {data.current_embedder.model ? ` · ${data.current_embedder.model}` : ''}
              </dd>
            </div>
            {!isFileBackend && (
              <>
                <div>
                  <dt>{t('memory.migration_vector_dimension')}</dt>
                  <dd>{data.current_embedder.dimension ?? t('memory.migration_not_probed_yet')}</dd>
                </div>
                <div>
                  <dt>{t('memory.migration_fingerprint_label')}</dt>
                  <dd className={ac('migration-mono')} title={data.current_embedder.fingerprint}>
                    {data.current_embedder.fingerprint || '—'}
                  </dd>
                </div>
              </>
            )}
          </dl>
          {spriteId && (
            <p className={ac('migration-scope-note')}>
              <ShieldCheck size={14} />
              <span>{t('memory.migration_instance_scope_note')}</span>
            </p>
          )}
        </section>

        <section className={ac('migration-section')}>
          <header>
            <div>
              <h3>
                {isFileBackend
                  ? t('memory.migration_markdown_storage_overview')
                  : t('memory.migration_vector_collection_status')}
              </h3>
              <p>
                {isFileBackend
                  ? t('memory.migration_file_collections_note')
                  : t('memory.migration_vector_collections_note')}
              </p>
            </div>
          </header>
          {data.collections.length > 0 ? (
            <div className={ac(`migration-collections${isFileBackend ? ' file' : ''}`)}>
              {data.collections.map((collection) => {
                const relationCount = collection.name === 'entities'
                return (
                  <article
                    className={ac(
                      `migration-collection${isFileBackend ? ' file' : ` status-${collection.status}`}`,
                    )}
                    key={collection.name}
                  >
                    <header>
                      <div>
                        <b>{t(collectionNameLabelKey(collection.name))}</b>
                        <code>{collection.name}</code>
                      </div>
                      {!isFileBackend && (
                        <span className={ac(`migration-pill ${collection.status}`)}>
                          {t(collectionStatusLabelKey(collection.status))}
                        </span>
                      )}
                    </header>
                    <dl className={ac(isFileBackend ? 'migration-collection-simple' : undefined)}>
                      <div>
                        <dt>
                          {t(
                            isFileBackend
                              ? relationCount
                                ? 'memory.migration_relations'
                                : 'memory.migration_memories'
                              : 'memory.migration_records',
                          )}
                        </dt>
                        <dd>{formatCount(collection.record_count)}</dd>
                      </div>
                      {!isFileBackend && (
                        <>
                          <div
                            className={ac(
                              collection.staged_lexical_count > 0 ? 'migration-staged' : '',
                            )}
                          >
                            <dt>{t('memory.migration_staged_lexical')}</dt>
                            <dd>{formatCount(collection.staged_lexical_count)}</dd>
                          </div>
                          <div>
                            <dt>{t('memory.migration_vector_dimension')}</dt>
                            <dd>{collection.dimension ?? t('memory.migration_not_probed_yet')}</dd>
                          </div>
                        </>
                      )}
                    </dl>
                    {!isFileBackend && (
                      <div className={ac('migration-collection-embedder')}>
                        <span>{t('memory.migration_recorded_embedding_model')}</span>
                        <b>{collection.embedder_model || t('memory.not_recorded')}</b>
                        <small className={ac(collection.embedder_fingerprint ? '' : 'legacy')}>
                          {collection.embedder_fingerprint
                            ? t('memory.migration_fingerprint', {
                                fingerprint: collection.embedder_fingerprint,
                              })
                            : t('memory.migration_no_recorded_fingerprint_legacy_store')}
                        </small>
                      </div>
                    )}
                  </article>
                )
              })}
            </div>
          ) : (
            <p className={ac('migration-empty')}>
              {t('memory.migration_this_store_has_no_collections_to_migrate')}
            </p>
          )}
        </section>

        <section className={ac('migration-section')}>
          <header>
            <div>
              <h3>{t('memory.migration_online_migration_actions')}</h3>
              <p>{t('memory.migration_online_actions_note')}</p>
            </div>
          </header>
          <div className={ac(`migration-actions${isFileBackend ? ' single' : ''}`)}>
            {data.current_backend === 'mem0' && (
              <article className={ac('migration-action migration-action-reembed')}>
                <header className={ac('migration-action-head')}>
                  <span className={ac('migration-action-icon')}>
                    <Database size={18} />
                  </span>
                  <div>
                    <h4>{t('memory.migration_rebuild_vectors_online_on_the_same_backend')}</h4>
                    <p>
                      {data.needs_reembed
                        ? t('memory.migration_rebuild_required_note')
                        : t('memory.migration_rebuild_description')}
                    </p>
                  </div>
                </header>
                <p className={ac('migration-action-detail')}>
                  {t('memory.migration_rebuild_read_write_behavior')}
                </p>
                {data.needs_reembed && (
                  <div className={ac('migration-banner')}>
                    <TriangleAlert size={16} />
                    <span>
                      {t('memory.migration_this_knowledge_base_needs_to_rebuild_its_vector_index')}
                    </span>
                  </div>
                )}
                <Button
                  type="button"
                  variant="primary"
                  disabled={!data.can_reembed || running || starting !== null}
                  onClick={() => void startReembed()}
                >
                  <Play size={15} />
                  {starting === 'reembed'
                    ? t('memory.migration_starting')
                    : t('memory.migration_rebuild_vectors_online')}
                </Button>
              </article>
            )}

            <article className={ac('migration-action migration-action-switch')}>
              <header className={ac('migration-action-head')}>
                <span className={ac('migration-action-icon')}>
                  <ArrowRightLeft size={18} />
                </span>
                <div>
                  <h4>{t('memory.migration_switch_long_term_memory_backend_in_place_hot_swap')}</h4>
                  <p>
                    {isFileBackend
                      ? t('memory.migration_switch_to_chroma_description')
                      : t('memory.migration_switch_to_file_description')}
                  </p>
                </div>
              </header>
              <div className={ac('migration-switch-controls')}>
                <div className={ac('migration-switch-target')}>
                  <span>{t('memory.migration_target_backend')}</span>
                  <b>
                    {isFileBackend ? <Database size={14} /> : <FileText size={14} />}
                    {t(backendLabelKey(targetBackend))}
                  </b>
                </div>
                {!target?.available && (
                  <div className={ac('notice amber migration-inline-notice')}>
                    <TriangleAlert size={16} />
                    <span>
                      {target?.reason
                        ? t('memory.migration_the_target_backend_is_currently_unavailable', {
                            reason: target.reason,
                          })
                        : t('memory.migration_target_configuration_required')}
                    </span>
                  </div>
                )}
                {isFileBackend && (
                  <details className={ac('migration-embedder')}>
                    <summary>
                      {t('memory.migration_custom_target_embedding_model_optional')}
                    </summary>
                    <div className={ac('migration-embedder-fields')}>
                      <Field label={t('memory.migration_embedding_model_type')}>
                        <Select
                          value={embedderKind}
                          options={[
                            {
                              value: 'default',
                              label: t('memory.migration_default_embedder'),
                            },
                            {
                              value: 'local',
                              label: t('memory.migration_local_embedding_model_local'),
                            },
                            {
                              value: 'openai_compat',
                              label: t('memory.migration_openai_compatible_endpoint_openai_compat'),
                            },
                            {
                              value: 'noop',
                              label: t('memory.migration_disable_vector_search_noop'),
                            },
                          ]}
                          onChange={(value) => setEmbedderKind(value as EmbedderChoice)}
                        />
                      </Field>
                      {(embedderKind === 'local' || embedderKind === 'openai_compat') && (
                        <>
                          <Field
                            label={t('memory.migration_embedding_model_name')}
                            hint={t('memory.migration_leave_empty_to_use_the_server_configuration')}
                          >
                            <Input
                              value={embedderModel}
                              disabled={running || starting !== null}
                              placeholder={t(
                                'memory.migration_leave_empty_to_use_the_server_configuration',
                              )}
                              onChange={(event) => setEmbedderModel(event.target.value)}
                            />
                          </Field>
                          <Field
                            label={t('memory.migration_endpoint_url_base_url')}
                            hint={t('memory.migration_leave_empty_to_use_the_server_configuration')}
                          >
                            <Input
                              value={embedderBaseUrl}
                              disabled={running || starting !== null}
                              placeholder={t(
                                'memory.migration_leave_empty_to_use_the_server_configuration',
                              )}
                              onChange={(event) => setEmbedderBaseUrl(event.target.value)}
                            />
                          </Field>
                          <Field
                            label={t('API Key')}
                            hint={t('memory.migration_leave_empty_to_use_the_server_configuration')}
                          >
                            <SecretInput
                              showLabel={t('common.show_api_key')}
                              hideLabel={t('common.hide_api_key')}
                              clearLabel={t('settings.clear_api_key')}
                              onClear={() => setEmbedderApiKey('')}
                              autoComplete="off"
                              value={embedderApiKey}
                              disabled={running || starting !== null}
                              placeholder={t(
                                'memory.migration_leave_empty_to_use_the_server_configuration',
                              )}
                              onChange={(event) => setEmbedderApiKey(event.target.value)}
                            />
                          </Field>
                        </>
                      )}
                    </div>
                  </details>
                )}
                <Button
                  type="button"
                  variant="primary"
                  disabled={!target?.available || running || starting !== null}
                  onClick={() => void startSwitch()}
                >
                  <ArrowRightLeft size={15} />
                  {starting === 'switch'
                    ? t('memory.migration_starting')
                    : isFileBackend
                      ? t('memory.migration_migrate_online_and_hot_swap_to_mem0')
                      : t('memory.migration_migrate_online_and_hot_swap_to_file')}
                </Button>
              </div>
            </article>
          </div>
        </section>

        {running && (
          <section className={ac('migration-progress')} role="status" aria-live="polite">
            <header className={ac('migration-progress-head')}>
              <div>
                <span className={ac('migration-eyebrow')}>
                  {migrationModeLabel(
                    t,
                    data.job.mode,
                    data.job.source_backend,
                    data.job.target_backend,
                  )}
                </span>
                <b>{t(migrationPhaseLabelKey(data.job.phase))}</b>
              </div>
              <strong>{percent}%</strong>
            </header>
            <div
              className={ac('migration-progress-track')}
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              aria-label={t('memory.migration_migration_progress')}
            >
              <i style={{ width: `${percent}%` }} />
            </div>
            <div className={ac('migration-progress-facts')}>
              <span>
                {t('memory.migration_total_progress_records', {
                  processed: formatCount(data.job.processed_records),
                  total: formatCount(data.job.total_records),
                })}
              </span>
              <span>
                {t('memory.migration_memory_progress_records', {
                  processed: formatCount(data.job.memories_processed),
                  total: formatCount(data.job.memories_total),
                })}
              </span>
              <span>
                {t('memory.migration_graph_edge_progress_records', {
                  processed: formatCount(data.job.graph_processed),
                  total: formatCount(data.job.graph_total),
                })}
              </span>
              <span>
                {t('memory.migration_incremental_records_reconciled', {
                  count: formatCount(data.job.delta_reconciled),
                })}
              </span>
            </div>
            <div className={ac('migration-progress-actions')}>
              <Button
                type="button"
                variant="danger"
                disabled={cancelling}
                onClick={() => void cancel()}
              >
                <X size={15} />
                {cancelling
                  ? t('memory.migration_cancelling')
                  : t('memory.migration_cancel_migration')}
              </Button>
            </div>
          </section>
        )}

        {data.job.state === 'completed' && (
          <div className={ac('notice success migration-outcome')} role="status">
            <Check size={17} />
            <div>
              <b>
                {data.job.mode === 'backend_switch' || data.job.hot_swapped
                  ? t('memory.migration_in_place_hot_swap_is_live_no_restart_needed')
                  : t('memory.migration_migration_complete_the_new_vector_indexes_are_active')}
              </b>
              <p>
                {t('memory.migration_completed_records_note', {
                  processed: formatCount(data.job.processed_records),
                  total: formatCount(data.job.total_records),
                  delta: formatCount(data.job.delta_reconciled),
                })}
              </p>
            </div>
          </div>
        )}

        {(data.job.state === 'failed' || data.job.state === 'cancelled') && (
          <div
            className={ac(
              `notice ${data.job.state === 'failed' ? 'error' : 'amber'} migration-outcome`,
            )}
            role={data.job.state === 'failed' ? 'alert' : 'status'}
          >
            <TriangleAlert size={17} />
            <div>
              <b>
                {t(
                  data.job.state === 'failed'
                    ? 'memory.migration_migration_failed'
                    : 'memory.migration_migration_cancelled',
                )}
              </b>
              <p>
                {data.job.error
                  ? t('memory.migration_error', { error: data.job.error })
                  : t('memory.migration_this_migration_did_not_complete_the_swap')}
              </p>
              <small>{t('memory.migration_source_preserved_note')}</small>
            </div>
          </div>
        )}

        {cleanupError && !cleanupOpen && (
          <div className={ac('notice error migration-outcome')} role="alert">
            <TriangleAlert size={16} />
            <span>{cleanupError}</span>
          </div>
        )}

        {cleanupResult && (
          <div
            className={ac(
              `notice ${cleanupResult.failed.length > 0 ? 'amber' : 'success'} migration-outcome`,
            )}
            role="status"
          >
            {cleanupResult.failed.length > 0 ? <TriangleAlert size={17} /> : <Check size={17} />}
            <div>
              <b>
                {t('memory.migration_cleanup_complete_deleted_items', {
                  count: cleanupResult.deleted.length,
                })}
              </b>
              {cleanupResult.failed.length > 0 && (
                <p>
                  {t('memory.migration_cleanup_failures', {
                    count: cleanupResult.failed.length,
                    names: cleanupResult.failed
                      .map((item) => `${item.name}: ${item.error}`)
                      .join(' · '),
                  })}
                </p>
              )}
              {cleanupResult.deleted.length > 0 && (
                <small className={ac('migration-deleted-names')}>
                  {cleanupResult.deleted.join(' · ')}
                </small>
              )}
            </div>
          </div>
        )}

        {cleanupTargets && (
          <section className={ac('migration-cleanup')}>
            <header>
              <div>
                <h3>
                  <Trash2 size={15} />
                  {t('memory.migration_old_backup_cleanup')}
                </h3>
                <p>{t('memory.migration_backup_cleanup_note')}</p>
              </div>
              <Button
                type="button"
                variant="danger"
                disabled={running || cleaning}
                onClick={openCleanup}
              >
                <Trash2 size={14} />
                {t('memory.migration_clean_up_old_backups')}
              </Button>
            </header>

            {data.backups.length > 0 && (
              <div className={ac('migration-backups')}>
                {data.backups.map((backup) => (
                  <article className={ac('migration-backup')} key={backup.id}>
                    <header>
                      <span className={ac(`migration-backup-kind ${backup.kind}`)}>
                        {t(backupKindLabelKey(backup.kind))}
                      </span>
                      <b title={backup.name}>{backup.name}</b>
                    </header>
                    <dl>
                      <div>
                        <dt>{t('memory.migration_records')}</dt>
                        <dd>
                          {backup.record_count === null ? '—' : formatCount(backup.record_count)}
                        </dd>
                      </div>
                      <div>
                        <dt>{t('memory.migration_vector_dimension')}</dt>
                        <dd>{backup.dimension ?? '—'}</dd>
                      </div>
                      <div>
                        <dt>{t('memory.migration_embedding_model')}</dt>
                        <dd>{backup.embedder_model || t('memory.not_recorded')}</dd>
                      </div>
                      <div>
                        <dt>{t('sprites.created')}</dt>
                        <dd>
                          {backup.created_at
                            ? formatDateTime(backup.created_at)
                            : t('common.unknown_time')}
                        </dd>
                      </div>
                    </dl>
                    <code>{backup.id}</code>
                  </article>
                ))}
              </div>
            )}

            {data.staging_leftovers.length > 0 && (
              <div className={ac('migration-staging')}>
                <div>
                  <b>{t('memory.migration_orphaned_staging_items')}</b>
                  <p>{t('memory.migration_staging_cleanup_note')}</p>
                </div>
                <div>
                  {data.staging_leftovers.map((name) => (
                    <code key={name}>{name}</code>
                  ))}
                </div>
              </div>
            )}
          </section>
        )}

        {cleanupOpen && (
          <ConfirmDialog
            title={t('memory.migration_clean_up_old_backups')}
            description={t('memory.migration_cleanup_confirmation', {
              count: data.backups.length,
              staging: data.staging_leftovers.length,
            })}
            tone="danger"
            confirmLabel={
              cleaning ? t('memory.migration_cleaning_up') : t('memory.migration_confirm_cleanup')
            }
            cancelLabel={t('common.cancel')}
            busy={cleaning}
            confirmDisabled={running || !confirmationName}
            error={cleanupError}
            confirmInput={{
              expected: confirmationName,
              label: t('runtime.type_name_to_confirm', { name: confirmationName }),
            }}
            onConfirm={() => void submitCleanup()}
            onDismiss={closeCleanup}
          />
        )}
      </div>
    </Panel>
  )
}
