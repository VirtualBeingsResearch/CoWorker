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
import { useEffect, useState, type FormEvent } from 'react';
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
} from 'lucide-react';

import type {
  MemoryBackendOptionInfo,
  MemoryMigrationCleanupResult,
  MemoryMigrationMode,
  MemoryMigrationStatus,
} from '../api/types';
import { formatDateTime } from '../lib/dateTime';
import { t } from '../i18n/admin';
import { Field, Loading, Panel, api, useLoad } from './primitives';
import { Select } from './Select';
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
} from './memoryMigration';

type Feedback = { kind: 'success' | 'error'; text: string };
type StartTarget = 'reembed' | 'switch';
type EmbedderChoice = 'default' | 'local' | 'openai_compat' | 'noop';

function errorText(caught: unknown, fallback: string): string {
  return caught instanceof Error && caught.message ? caught.message : fallback;
}

function formatCount(value: number | null | undefined): string {
  return Number(value || 0).toLocaleString();
}

function embedderOverride(
  choice: EmbedderChoice,
  model: string,
  baseUrl: string,
  apiKey: string,
): Record<string, string> | undefined {
  if (choice === 'default') return undefined;
  const embedder: Record<string, string> = { kind: choice };
  if (choice === 'noop') return embedder;
  if (model.trim()) embedder['model'] = model.trim();
  if (baseUrl.trim()) embedder['base_url'] = baseUrl.trim();
  if (apiKey.trim()) embedder['api_key'] = apiKey.trim();
  return embedder;
}

function migrationModeLabel(
  mode: MemoryMigrationMode | null,
  sourceBackend: string | null,
  targetBackend: string | null,
): string {
  if (mode !== 'backend_switch') return t('同后端向量重建');
  return t('跨后端热切换：{{source}} → {{target}}', {
    source: sourceBackend ? t(backendLabelKey(sourceBackend)) : '—',
    target: targetBackend ? t(backendLabelKey(targetBackend)) : '—',
  });
}

export function MemoryMigrationPanel({
  confirmationName,
  spriteId,
}: {
  confirmationName: string;
  spriteId?: string;
}) {
  const { data, error, setData } = useLoad(
    () => api<MemoryMigrationStatus>('/api/admin/memory/migration'),
    [],
  );
  const [probing, setProbing] = useState(false);
  const [starting, setStarting] = useState<StartTarget | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [typedName, setTypedName] = useState('');
  const [cleaning, setCleaning] = useState(false);
  const [cleanupError, setCleanupError] = useState('');
  const [cleanupResult, setCleanupResult] = useState<MemoryMigrationCleanupResult | null>(null);
  const [embedderKind, setEmbedderKind] = useState<EmbedderChoice>('default');
  const [embedderModel, setEmbedderModel] = useState('');
  const [embedderBaseUrl, setEmbedderBaseUrl] = useState('');
  const [embedderApiKey, setEmbedderApiKey] = useState('');

  const running = data?.job.state === 'running';

  // Poll only while the coordinator reports a live run. The effect tears down
  // the interval as soon as the status flips to completed, failed, or cancelled.
  useEffect(() => {
    if (!(data?.job.state === 'running')) return;
    let active = true;
    const timer = window.setInterval(() => {
      void api<MemoryMigrationStatus>('/api/admin/memory/migration')
        .then((next) => {
          if (active) setData(next);
        })
        .catch(() => undefined);
    }, 1500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [data?.job.state, setData]);

  if (!data) return <Loading error={error} />;

  const summaryTone = migrationSummaryTone(data);
  const summaryLabel = t(migrationSummaryLabelKey(data));
  const percent = migrationPercent(data.job);
  const isFileBackend = data.current_backend === 'file';
  const target: MemoryBackendOptionInfo | undefined = otherBackendOption(data);
  const targetBackend = target?.backend ?? (isFileBackend ? 'mem0' : 'file');
  const cleanupTargets = hasCleanupTargets(data);

  const refreshStatus = async () => {
    const next = await api<MemoryMigrationStatus>('/api/admin/memory/migration');
    setData(next);
  };

  const probe = async () => {
    setProbing(true);
    setFeedback(null);
    try {
      const next = await api<MemoryMigrationStatus>('/api/admin/memory/migration?probe=1');
      setData(next);
      setFeedback({ kind: 'success', text: t('嵌入模型探测完成') });
    } catch (caught) {
      setFeedback({
        kind: 'error',
        text: t('探测嵌入模型失败：{{error}}', { error: errorText(caught, t('未知错误')) }),
      });
    } finally {
      setProbing(false);
    }
  };

  const startMigration = async (
    targetKind: StartTarget,
    request: { target_backend: 'file' | 'mem0'; embedder?: Record<string, string> },
  ) => {
    setStarting(targetKind);
    setFeedback(null);
    try {
      await api('/api/admin/memory/migration/start', {
        method: 'POST',
        body: JSON.stringify(request),
      });
      await refreshStatus();
      setFeedback({ kind: 'success', text: t('在线迁移已开始') });
    } catch (caught) {
      setFeedback({
        kind: 'error',
        text: t('开始迁移失败：{{error}}', { error: errorText(caught, t('未知错误')) }),
      });
    } finally {
      setStarting(null);
    }
  };

  const startReembed = () => startMigration('reembed', { target_backend: 'mem0' });

  const startSwitch = () => {
    if (!target?.available) return;
    if (isFileBackend) {
      const embedder = embedderOverride(embedderKind, embedderModel, embedderBaseUrl, embedderApiKey);
      return startMigration('switch', {
        target_backend: 'mem0',
        ...(embedder ? { embedder } : {}),
      });
    }
    return startMigration('switch', { target_backend: 'file' });
  };

  const cancel = async () => {
    setCancelling(true);
    setFeedback(null);
    try {
      await api('/api/admin/memory/migration/cancel', { method: 'POST' });
      await refreshStatus();
      setFeedback({ kind: 'success', text: t('取消请求已发出') });
    } catch (caught) {
      setFeedback({
        kind: 'error',
        text: t('取消迁移失败：{{error}}', { error: errorText(caught, t('未知错误')) }),
      });
    } finally {
      setCancelling(false);
    }
  };

  const openCleanup = () => {
    setTypedName('');
    setCleanupError('');
    setCleanupResult(null);
    setCleanupOpen(true);
  };

  const closeCleanup = () => {
    if (cleaning) return;
    setCleanupOpen(false);
    setTypedName('');
    setCleanupError('');
  };

  const submitCleanup = async (event: FormEvent) => {
    event.preventDefault();
    if (cleaning || running || !confirmationName || typedName !== confirmationName) return;
    setCleaning(true);
    setCleanupError('');
    try {
      const result = await api<MemoryMigrationCleanupResult>(
        '/api/admin/memory/migration/backups/cleanup',
        {
          method: 'POST',
          body: JSON.stringify({
            confirm_name: typedName,
            include_staging_leftovers: true,
          }),
        },
      );
      setCleanupResult(result);
      setCleanupOpen(false);
      setTypedName('');
      await refreshStatus();
    } catch (caught) {
      setCleanupError(errorText(caught, t('请求失败')));
    } finally {
      setCleaning(false);
    }
  };

  return (
    <Panel
      title={t('长期记忆迁移')}
      note={t('在 file 与 mem0 之间在线热切换长期记忆后端，或同后端重建向量；完成后可确认清理备份。')}
      className="migration-panel"
      action={
        <button
          type="button"
          className="ghost"
          onClick={() => void probe()}
          disabled={probing || running}
        >
          <RefreshCw size={14} className={probing ? 'migration-spin' : undefined} />
          {probing ? t('正在探测…') : t('探测并刷新')}
        </button>
      }
    >
      {feedback && (
        <div
          className={`notice ${feedback.kind === 'error' ? 'error' : 'success'}`}
          role={feedback.kind === 'error' ? 'alert' : 'status'}
        >
          <span>{feedback.text}</span>
        </div>
      )}

      <section className="migration-overview">
        <header className="migration-overview-head">
          <div>
            <span className="migration-eyebrow">{t('当前长期记忆后端')}</span>
            <h3>
              <span className={`migration-backend-pill ${data.current_backend}`}>
                {t(backendLabelKey(data.current_backend))}
              </span>
            </h3>
          </div>
          <span className={`migration-badge ${summaryTone}`}>
            <i aria-hidden="true" />
            {summaryLabel}
          </span>
        </header>
        <dl className="migration-facts">
          <div>
            <dt>{t('存储')}</dt>
            <dd className="migration-mono" title={data.store_name}>{data.store_name || '—'}</dd>
          </div>
          <div>
            <dt>{t('当前嵌入模型')}</dt>
            <dd>
              {data.current_embedder.kind}
              {data.current_embedder.model ? ` · ${data.current_embedder.model}` : ''}
            </dd>
          </div>
          <div>
            <dt>{t('向量维度')}</dt>
            <dd>{data.current_embedder.dimension ?? t('待探测')}</dd>
          </div>
          <div>
            <dt>{t('指纹')}</dt>
            <dd className="migration-mono" title={data.current_embedder.fingerprint}>
              {data.current_embedder.fingerprint || '—'}
            </dd>
          </div>
        </dl>
        {spriteId && (
          <p className="migration-scope-note">
            <ShieldCheck size={14} />
            <span>{t('迁移作用于整个实例：主线与所有精灵共用同一套长期记忆存储。')}</span>
          </p>
        )}
      </section>

      <section className="migration-section">
        <header>
          <div>
            <h3>{isFileBackend ? t('Markdown 存储概览') : t('向量集合状态')}</h3>
            <p>
              {isFileBackend
                ? t('Markdown 记忆文件与实体关系卡分别保存记忆和关系；切换时两者会一起迁移。')
                : t('长期记忆与关系图各自保存向量集合，迁移会同时处理两者。')}
            </p>
          </div>
        </header>
        {data.collections.length > 0 ? (
          <div className="migration-collections">
            {data.collections.map((collection) => {
              const relationCount = collection.name === 'entities';
              return (
                <article
                  className={`migration-collection${isFileBackend ? ' file' : ` status-${collection.status}`}`}
                  key={collection.name}
                >
                  <header>
                    <div>
                      <b>{t(collectionNameLabelKey(collection.name))}</b>
                      <code>{collection.name}</code>
                    </div>
                    {!isFileBackend && (
                      <span className={`migration-pill ${collection.status}`}>
                        {t(collectionStatusLabelKey(collection.status))}
                      </span>
                    )}
                  </header>
                  <dl className={isFileBackend ? 'migration-collection-simple' : undefined}>
                    <div>
                      <dt>
                        {t(
                          isFileBackend
                            ? relationCount ? '关系条数' : '记忆条数'
                            : '记录数',
                        )}
                      </dt>
                      <dd>{formatCount(collection.record_count)}</dd>
                    </div>
                    {!isFileBackend && (
                      <>
                        <div className={collection.staged_lexical_count > 0 ? 'migration-staged' : ''}>
                          <dt>{t('词法暂存')}</dt>
                          <dd>{formatCount(collection.staged_lexical_count)}</dd>
                        </div>
                        <div>
                          <dt>{t('向量维度')}</dt>
                          <dd>{collection.dimension ?? t('待探测')}</dd>
                        </div>
                      </>
                    )}
                  </dl>
                  {!isFileBackend && (
                    <div className="migration-collection-embedder">
                      <span>{t('已记录嵌入模型')}</span>
                      <b>{collection.embedder_model || t('未记录')}</b>
                      <small className={collection.embedder_fingerprint ? '' : 'legacy'}>
                        {collection.embedder_fingerprint
                          ? t('指纹 {{fingerprint}}', {
                            fingerprint: collection.embedder_fingerprint,
                          })
                          : t('未记录指纹（旧库）')}
                      </small>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        ) : (
          <p className="migration-empty">{t('当前存储没有可迁移的集合。')}</p>
        )}
      </section>

      <section className="migration-section">
        <header>
          <div>
            <h3>{t('在线迁移操作')}</h3>
            <p>{t('两种操作都在线完成，不会停服；迁移结束后会保留备份，供你确认清理。')}</p>
          </div>
        </header>
        <div className={`migration-actions${isFileBackend ? ' single' : ''}`}>
          {data.current_backend === 'mem0' && (
            <article className="migration-action migration-action-reembed">
              <header className="migration-action-head">
                <span className="migration-action-icon">
                  <Database size={18} />
                </span>
                <div>
                  <h4>{t('同后端在线重建向量')}</h4>
                  <p>
                    {data.needs_reembed
                      ? t('当前集合与嵌入模型不一致或存在词法暂存，需要重建向量索引。')
                      : t('可随时重建向量索引，让所有历史记录与当前嵌入模型保持一致。')}
                  </p>
                </div>
              </header>
              <p className="migration-action-detail">
                {t('重建期间读取会安全回退到词法检索，新写入先暂存为词法记录；切换前会追平增量写入，并保留旧集合作为备份。')}
              </p>
              {data.needs_reembed && (
                <div className="migration-banner">
                  <TriangleAlert size={16} />
                  <span>{t('当前知识库需要重新建立向量索引')}</span>
                </div>
              )}
              <button
                type="button"
                className="primary"
                disabled={!data.can_reembed || running || starting !== null}
                onClick={() => void startReembed()}
              >
                <Play size={15} />
                {starting === 'reembed' ? t('正在启动…') : t('在线重建向量')}
              </button>
            </article>
          )}

          <article className="migration-action migration-action-switch">
            <header className="migration-action-head">
              <span className="migration-action-icon">
                <ArrowRightLeft size={18} />
              </span>
              <div>
                <h4>{t('切换长期记忆后端（原地热切换）')}</h4>
                <p>
                  {isFileBackend
                    ? t('把 Markdown 长期记忆与实体关系卡迁移到 Chroma 向量库，在线切换且无需重启。')
                    : t('将全部记忆与时间关系导出为 Markdown 与 Obsidian 实体关系卡，在线切换且无需重启；旧 Chroma 数据会归档为备份，等待你确认清理。')}
                </p>
              </div>
            </header>
            <div className="migration-switch-target">
              <span>{t('目标后端')}</span>
              <b>
                {isFileBackend ? <Database size={14} /> : <FileText size={14} />}
                {t(backendLabelKey(targetBackend))}
              </b>
            </div>
            {!target?.available && (
              <div className="notice amber migration-inline-notice">
                <TriangleAlert size={16} />
                <span>
                  {target?.reason
                    ? t('目标后端当前不可用：{{reason}}', { reason: target.reason })
                    : t('目标后端当前不可用，请先修复配置后再迁移。')}
                </span>
              </div>
            )}
            {isFileBackend && (
              <details className="migration-embedder">
                <summary>{t('自定义目标嵌入模型（可选）')}</summary>
                <div className="migration-embedder-fields">
                  <Field label={t('嵌入模型类型')}>
                    <Select
                      value={embedderKind}
                      options={[
                        { value: 'default', label: t('默认配置（沿用服务器当前嵌入模型）') },
                        { value: 'local', label: t('本地嵌入模型（local）') },
                        { value: 'openai_compat', label: t('OpenAI 兼容接口（openai_compat）') },
                        { value: 'noop', label: t('禁用向量检索（noop）') },
                      ]}
                      onChange={(value) => setEmbedderKind(value as EmbedderChoice)}
                    />
                  </Field>
                  {(embedderKind === 'local' || embedderKind === 'openai_compat') && (
                    <>
                      <Field label={t('嵌入模型名称')} hint={t('留空沿用服务器配置')}>
                        <input
                          value={embedderModel}
                          disabled={running || starting !== null}
                          placeholder={t('留空沿用服务器配置')}
                          onChange={(event) => setEmbedderModel(event.target.value)}
                        />
                      </Field>
                      <Field label={t('接口地址（Base URL）')} hint={t('留空沿用服务器配置')}>
                        <input
                          value={embedderBaseUrl}
                          disabled={running || starting !== null}
                          placeholder={t('留空沿用服务器配置')}
                          onChange={(event) => setEmbedderBaseUrl(event.target.value)}
                        />
                      </Field>
                      <Field label={t('API Key')} hint={t('留空沿用服务器配置')}>
                        <input
                          type="password"
                          autoComplete="off"
                          value={embedderApiKey}
                          disabled={running || starting !== null}
                          placeholder={t('留空沿用服务器配置')}
                          onChange={(event) => setEmbedderApiKey(event.target.value)}
                        />
                      </Field>
                    </>
                  )}
                </div>
              </details>
            )}
            <button
              type="button"
              className="primary"
              disabled={!target?.available || running || starting !== null}
              onClick={() => void startSwitch()}
            >
              <ArrowRightLeft size={15} />
              {starting === 'switch'
                ? t('正在启动…')
                : isFileBackend
                  ? t('在线迁移并热切换到 mem0')
                  : t('在线迁移并热切换到 file')}
            </button>
          </article>
        </div>
      </section>

      {running && (
        <section className="migration-progress" role="status" aria-live="polite">
          <header className="migration-progress-head">
            <div>
              <span className="migration-eyebrow">
                {migrationModeLabel(data.job.mode, data.job.source_backend, data.job.target_backend)}
              </span>
              <b>{t(migrationPhaseLabelKey(data.job.phase))}</b>
            </div>
            <strong>{percent}%</strong>
          </header>
          <div
            className="migration-progress-track"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-label={t('迁移进度')}
          >
            <i style={{ width: `${percent}%` }} />
          </div>
          <div className="migration-progress-facts">
            <span>
              {t('总进度 {{processed}} / {{total}} 条', {
                processed: formatCount(data.job.processed_records),
                total: formatCount(data.job.total_records),
              })}
            </span>
            <span>
              {t('记忆进度 {{processed}} / {{total}} 条', {
                processed: formatCount(data.job.memories_processed),
                total: formatCount(data.job.memories_total),
              })}
            </span>
            <span>
              {t('关系边进度 {{processed}} / {{total}} 条', {
                processed: formatCount(data.job.graph_processed),
                total: formatCount(data.job.graph_total),
              })}
            </span>
            <span>
              {t('增量追平 {{count}} 条', {
                count: formatCount(data.job.delta_reconciled),
              })}
            </span>
          </div>
          <div className="migration-progress-actions">
            <button
              type="button"
              className="danger-outline"
              disabled={cancelling}
              onClick={() => void cancel()}
            >
              <X size={15} />
              {cancelling ? t('正在取消…') : t('取消迁移')}
            </button>
          </div>
        </section>
      )}

      {data.job.state === 'completed' && (
        <div className="notice success migration-outcome" role="status">
          <Check size={17} />
          <div>
            <b>
              {data.job.mode === 'backend_switch' || data.job.hot_swapped
                ? t('原地热切换生效（无需重启）')
                : t('迁移完成，新向量索引已切换')}
            </b>
            <p>
              {t('已处理 {{processed}} / {{total}} 条记录，增量追平 {{delta}} 条。清理备份前，请先验证新的长期记忆检索符合预期。', {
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
          className={`notice ${data.job.state === 'failed' ? 'error' : 'amber'} migration-outcome`}
          role={data.job.state === 'failed' ? 'alert' : 'status'}
        >
          <TriangleAlert size={17} />
          <div>
            <b>{t(data.job.state === 'failed' ? '迁移失败' : '迁移已取消')}</b>
            <p>
              {data.job.error
                ? t('错误信息：{{error}}', { error: data.job.error })
                : t('本次迁移未完成切换。')}
            </p>
            <small>{t('原始后端仍然在线且数据未被修改；修复问题后可以重新开始迁移。')}</small>
          </div>
        </div>
      )}

      {cleanupError && !cleanupOpen && (
        <div className="notice error migration-outcome" role="alert">
          <TriangleAlert size={16} />
          <span>{cleanupError}</span>
        </div>
      )}

      {cleanupResult && (
        <div
          className={`notice ${cleanupResult.failed.length > 0 ? 'amber' : 'success'} migration-outcome`}
          role="status"
        >
          {cleanupResult.failed.length > 0 ? <TriangleAlert size={17} /> : <Check size={17} />}
          <div>
            <b>{t('清理完成：已删除 {{count}} 项', { count: cleanupResult.deleted.length })}</b>
            {cleanupResult.failed.length > 0 && (
              <p>
                {t('{{count}} 项清理失败：{{names}}', {
                  count: cleanupResult.failed.length,
                  names: cleanupResult.failed
                    .map((item) => `${item.name}: ${item.error}`)
                    .join(' · '),
                })}
              </p>
            )}
            {cleanupResult.deleted.length > 0 && (
              <small className="migration-deleted-names">
                {cleanupResult.deleted.join(' · ')}
              </small>
            )}
          </div>
        </div>
      )}

      {cleanupTargets && (
        <section className="migration-cleanup">
          <header>
            <div>
              <h3>
                <Trash2 size={15} />
                {t('旧备份清理')}
              </h3>
              <p>{t('迁移会保留旧后端数据作为备份。请先验证新的长期记忆检索正常，再输入确认名清理；清理后无法恢复。')}</p>
            </div>
            <button
              type="button"
              className="danger-outline"
              disabled={running || cleaning}
              onClick={openCleanup}
            >
              <Trash2 size={14} />
              {t('清理旧备份')}
            </button>
          </header>

          {data.backups.length > 0 && (
            <div className="migration-backups">
              {data.backups.map((backup) => (
                <article className="migration-backup" key={backup.id}>
                  <header>
                    <span className={`migration-backup-kind ${backup.kind}`}>
                      {t(backupKindLabelKey(backup.kind))}
                    </span>
                    <b title={backup.name}>{backup.name}</b>
                  </header>
                  <dl>
                    <div>
                      <dt>{t('记录数')}</dt>
                      <dd>{backup.record_count === null ? '—' : formatCount(backup.record_count)}</dd>
                    </div>
                    <div>
                      <dt>{t('向量维度')}</dt>
                      <dd>{backup.dimension ?? '—'}</dd>
                    </div>
                    <div>
                      <dt>{t('嵌入模型')}</dt>
                      <dd>{backup.embedder_model || t('未记录')}</dd>
                    </div>
                    <div>
                      <dt>{t('创建时间')}</dt>
                      <dd>
                        {backup.created_at
                          ? formatDateTime(backup.created_at)
                          : t('时间未知')}
                      </dd>
                    </div>
                  </dl>
                  <code>{backup.id}</code>
                </article>
              ))}
            </div>
          )}

          {data.staging_leftovers.length > 0 && (
            <div className="migration-staging">
              <div>
                <b>{t('遗留暂存项')}</b>
                <p>{t('这些是迁移中断后留下的暂存项，可以随旧备份一起清理。')}</p>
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
        <div className="modal-layer">
          <form
            className="confirm-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="migration-cleanup-title"
            onSubmit={(event) => void submitCleanup(event)}
          >
            <TriangleAlert size={28} />
            <h3 id="migration-cleanup-title">{t('清理旧备份')}</h3>
            <p>
              {t('将永久删除 {{count}} 个备份与 {{staging}} 个遗留暂存项。删除后无法恢复，请确认新的长期记忆检索已经验证通过。', {
                count: data.backups.length,
                staging: data.staging_leftovers.length,
              })}
            </p>
            <Field label={t('输入“{{name}}”以确认', { name: confirmationName })}>
              <input
                autoFocus
                disabled={cleaning}
                value={typedName}
                onChange={(event) => setTypedName(event.target.value)}
              />
            </Field>
            {cleanupError && (
              <div className="notice error" role="alert">
                <span>{cleanupError}</span>
              </div>
            )}
            <div className="panel-actions">
              <button type="button" className="ghost" disabled={cleaning} onClick={closeCleanup}>
                {t('取消')}
              </button>
              <button
                type="submit"
                className="danger-solid"
                disabled={
                  cleaning
                  || running
                  || !confirmationName
                  || typedName !== confirmationName
                }
              >
                {cleaning ? t('正在清理…') : t('确认清理')}
              </button>
            </div>
          </form>
        </div>
      )}
    </Panel>
  );
}
