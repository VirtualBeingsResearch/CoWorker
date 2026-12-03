/**
 * Care Station panel for migrating the long-term memory vector index online and
 * cleaning up the old collections after the operator verifies retrieval.
 *
 * The status endpoint reports the whole instance, so the panel stays identical
 * for the main line and every sprite; `spriteId` only adds a scope note. While a
 * migration runs the panel polls every 1.5 seconds. Cleanup always requires the
 * same typed-name confirmation as the rest of the destructive admin actions.
 */
import { useEffect, useState, type FormEvent } from 'react';
import {
  Check,
  Database,
  Play,
  RefreshCw,
  ShieldCheck,
  TriangleAlert,
  Trash2,
  X,
} from 'lucide-react';

import type {
  MemoryReembedCleanupResult,
  MemoryReembedStatus,
} from '../api/types';
import { formatDateTime } from '../lib/dateTime';
import { t } from '../i18n/admin';
import { Field, Loading, Panel, api, useLoad } from './primitives';
import {
  backupSourceLabelKey,
  collectionLabelKey,
  collectionStatusLabelKey,
  hasCleanupTargets,
  reembedNeedsAttention,
  reembedPercent,
  reembedPhaseLabelKey,
  reembedSummaryLabelKey,
  reembedSummaryTone,
} from './memoryReembed';

type Feedback = { kind: 'success' | 'error'; text: string };

function errorText(caught: unknown, fallback: string): string {
  return caught instanceof Error && caught.message ? caught.message : fallback;
}

export function MemoryReembedPanel({
  confirmationName,
  spriteId,
}: {
  confirmationName: string;
  spriteId?: string;
}) {
  const { data, error, setData } = useLoad(
    () => api<MemoryReembedStatus>('/api/admin/memory/reembed'),
    [],
  );
  const [probing, setProbing] = useState(false);
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [typedName, setTypedName] = useState('');
  const [cleaning, setCleaning] = useState(false);
  const [cleanupError, setCleanupError] = useState('');
  const [cleanupResult, setCleanupResult] = useState<MemoryReembedCleanupResult | null>(null);

  const running = data?.job.state === 'running';

  // Poll only while the coordinator reports a live run. The effect tears down
  // the interval as soon as the status flips to completed, failed, or cancelled.
  useEffect(() => {
    if (data?.job.state !== 'running') return;
    let active = true;
    const timer = window.setInterval(() => {
      void api<MemoryReembedStatus>('/api/admin/memory/reembed')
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

  const summaryTone = reembedSummaryTone(data);
  const summaryLabel = t(reembedSummaryLabelKey(data));
  const needsAttention = reembedNeedsAttention(data);
  const percent = reembedPercent(data.job);

  const refreshStatus = async () => {
    const next = await api<MemoryReembedStatus>('/api/admin/memory/reembed');
    setData(next);
  };

  const probe = async () => {
    setProbing(true);
    setFeedback(null);
    try {
      const next = await api<MemoryReembedStatus>('/api/admin/memory/reembed?probe=1');
      setData(next);
      setFeedback({
        kind: 'success',
        text: next.supported ? t('嵌入模型探测完成') : t('状态已刷新'),
      });
    } catch (caught) {
      setFeedback({
        kind: 'error',
        text: t('探测嵌入模型失败：{{error}}', { error: errorText(caught, t('未知错误')) }),
      });
    } finally {
      setProbing(false);
    }
  };

  const start = async () => {
    setStarting(true);
    setFeedback(null);
    try {
      await api('/api/admin/memory/reembed/start', { method: 'POST' });
      await refreshStatus();
      setFeedback({ kind: 'success', text: t('在线迁移已开始') });
    } catch (caught) {
      setFeedback({
        kind: 'error',
        text: t('开始迁移失败：{{error}}', { error: errorText(caught, t('未知错误')) }),
      });
    } finally {
      setStarting(false);
    }
  };

  const cancel = async () => {
    setCancelling(true);
    setFeedback(null);
    try {
      await api('/api/admin/memory/reembed/cancel', { method: 'POST' });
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
      const result = await api<MemoryReembedCleanupResult>(
        '/api/admin/memory/reembed/backups/cleanup',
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
      title="向量索引迁移"
      note="在线重建长期记忆与关系图的向量索引；切换后可确认清理旧备份。"
      className="reembed-panel"
      action={
        <button
          type="button"
          className="ghost"
          onClick={() => void probe()}
          disabled={probing || running}
        >
          <RefreshCw size={14} className={probing ? 'reembed-spin' : undefined} />
          {probing ? t('正在探测…') : data.supported ? t('探测模型并刷新') : t('刷新')}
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

      {!data.supported ? (
        <div className="reembed-unsupported">
          <span className="reembed-unsupported-mark">
            <Database size={20} />
          </span>
          <div>
            <b>{t('当前存储不使用 Chroma 向量索引')}</b>
            <p>
              {t('存储 {{store}} 不需要嵌入模型迁移，长期记忆会继续按现有方式工作。', {
                store: data.store_name || '—',
              })}
            </p>
          </div>
        </div>
      ) : (
        <>
          <section className={`reembed-overview${needsAttention ? ' attention' : ''}`}>
            <header className="reembed-overview-head">
              <div>
                <span className="reembed-eyebrow">{t('当前嵌入模型')}</span>
                <h3>
                  {data.current_embedder.kind || t('未知')}
                  <span>{' · '}{data.current_embedder.model || t('默认模型')}</span>
                </h3>
              </div>
              <span className={`reembed-badge ${summaryTone}`}>
                <i aria-hidden="true" />
                {summaryLabel}
              </span>
            </header>
            <dl className="reembed-facts">
              <div>
                <dt>{t('存储')}</dt>
                <dd className="reembed-mono" title={data.store_name}>{data.store_name || '—'}</dd>
              </div>
              <div>
                <dt>{t('嵌入模型')}</dt>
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
                <dd className="reembed-mono" title={data.current_embedder.fingerprint}>
                  {data.current_embedder.fingerprint || '—'}
                </dd>
              </div>
            </dl>
            {spriteId && (
              <p className="reembed-scope-note">
                <ShieldCheck size={14} />
                <span>{t('向量索引迁移作用于整个实例：主线与所有精灵共用同一套集合。')}</span>
              </p>
            )}
          </section>

          {data.collections.some((collection) => collection.status === 'embedder_unavailable') && (
            <div className="notice amber reembed-inline-notice">
              <TriangleAlert size={16} />
              <span>{t('当前嵌入模型不可用：请先在模型设置中配置可用的嵌入模型，再开始迁移。')}</span>
            </div>
          )}

          {data.needs_migration && (
            <div className="reembed-banner">
              <TriangleAlert size={17} />
              <div>
                <b>{t('当前知识库需要重新建立向量索引')}</b>
                <p>
                  {t('迁移完成前，现有读取会安全回退到词法检索；新的写入会暂存为词法记录，不会丢失。在线迁移不会停服，并会在切换前追平迁移期间产生的并发写入。')}
                </p>
              </div>
            </div>
          )}

          <section className="reembed-section">
            <header>
              <div>
                <h3>{t('集合状态')}</h3>
                <p>{t('长期记忆与关系图各自保存向量集合，迁移会同时处理两者。')}</p>
              </div>
            </header>
            {data.collections.length > 0 ? (
              <div className="reembed-collections">
                {data.collections.map((collection) => (
                  <article
                    className={`reembed-collection status-${collection.status}`}
                    key={collection.name}
                  >
                    <header>
                      <div>
                        <b>{t(collectionLabelKey(collection.name))}</b>
                        <code>{collection.name}</code>
                      </div>
                      <span className={`reembed-pill ${collection.status}`}>
                        {t(collectionStatusLabelKey(collection.status))}
                      </span>
                    </header>
                    <dl>
                      <div>
                        <dt>{t('记录数')}</dt>
                        <dd>{collection.record_count.toLocaleString()}</dd>
                      </div>
                      <div className={collection.staged_lexical_count > 0 ? 'reembed-staged' : ''}>
                        <dt>{t('词法暂存')}</dt>
                        <dd>{collection.staged_lexical_count.toLocaleString()}</dd>
                      </div>
                      <div>
                        <dt>{t('向量维度')}</dt>
                        <dd>{collection.dimension ?? t('待探测')}</dd>
                      </div>
                    </dl>
                    <div className="reembed-collection-embedder">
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
                  </article>
                ))}
              </div>
            ) : (
              <p className="reembed-empty">{t('当前存储没有可迁移的向量集合。')}</p>
            )}
          </section>

          <section className="reembed-runner">
            <header>
              <div>
                <h3>{t('在线迁移')}</h3>
                <p>{t('服务保持在线；迁移完成后会切换集合，并保留旧集合作为备份。')}</p>
              </div>
              <div className="reembed-runner-actions">
                <button
                  type="button"
                  className="primary"
                  disabled={!data.can_start || running || starting}
                  onClick={() => void start()}
                >
                  <Play size={15} />
                  {starting ? t('正在启动…') : t('开始在线迁移')}
                </button>
                {running && (
                  <button
                    type="button"
                    className="danger-outline"
                    disabled={cancelling}
                    onClick={() => void cancel()}
                  >
                    <X size={15} />
                    {cancelling ? t('正在取消…') : t('取消迁移')}
                  </button>
                )}
              </div>
            </header>

            {running && (
              <div className="reembed-progress" role="status" aria-live="polite">
                <div className="reembed-progress-head">
                  <span>{t(reembedPhaseLabelKey(data.job.phase))}</span>
                  <b>{percent}%</b>
                </div>
                <div
                  className="reembed-progress-track"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent}
                  aria-label={t('迁移进度')}
                >
                  <i style={{ width: `${percent}%` }} />
                </div>
                <div className="reembed-progress-facts">
                  <span>
                    {t('总进度 {{processed}} / {{total}} 条', {
                      processed: data.job.processed_records.toLocaleString(),
                      total: data.job.total_records.toLocaleString(),
                    })}
                  </span>
                  <span>
                    {t('记忆进度 {{processed}} / {{total}} 条', {
                      processed: data.job.memories_processed.toLocaleString(),
                      total: data.job.memories_total.toLocaleString(),
                    })}
                  </span>
                  <span>
                    {t('关系边进度 {{processed}} / {{total}} 条', {
                      processed: data.job.graph_processed.toLocaleString(),
                      total: data.job.graph_total.toLocaleString(),
                    })}
                  </span>
                  <span>
                    {t('增量追平 {{count}} 条', {
                      count: data.job.delta_reconciled.toLocaleString(),
                    })}
                  </span>
                </div>
              </div>
            )}

            {data.job.state === 'completed' && (
              <div className="notice success reembed-outcome" role="status">
                <Check size={17} />
                <div>
                  <b>{t('迁移完成，新向量索引已切换')}</b>
                  <p>
                    {t('已迁移 {{processed}} / {{total}} 条记录，增量追平 {{delta}} 条。清理旧备份前，请先验证新的向量检索效果符合预期。', {
                      processed: data.job.processed_records.toLocaleString(),
                      total: data.job.total_records.toLocaleString(),
                      delta: data.job.delta_reconciled.toLocaleString(),
                    })}
                  </p>
                </div>
              </div>
            )}

            {(data.job.state === 'failed' || data.job.state === 'cancelled') && (
              <div
                className={`notice ${data.job.state === 'failed' ? 'error' : 'amber'} reembed-outcome`}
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
                  <small>
                    {t('原始集合仍然完整保留，检索可以继续使用；修复问题后可以重新开始迁移。')}
                  </small>
                </div>
              </div>
            )}
          </section>

          {cleanupError && !cleanupOpen && (
            <div className="notice error reembed-outcome" role="alert">
              <TriangleAlert size={16} />
              <span>{cleanupError}</span>
            </div>
          )}

          {cleanupResult && (
            <div
              className={`notice ${cleanupResult.failed.length > 0 ? 'amber' : 'success'} reembed-outcome`}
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
                  <small className="reembed-deleted-names">
                    {cleanupResult.deleted.join(' · ')}
                  </small>
                )}
              </div>
            </div>
          )}

          {hasCleanupTargets(data) && (
            <section className="reembed-cleanup">
              <header>
                <div>
                  <h3>
                    <Trash2 size={15} />
                    {t('旧备份清理')}
                  </h3>
                  <p>
                    {t('切换完成后，旧集合会保留为备份。请先验证新的向量检索正常，再输入确认名清理；清理后无法恢复。')}
                  </p>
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
                <div className="reembed-backups">
                  {data.backups.map((backup) => (
                    <article className="reembed-backup" key={backup.name}>
                      <header>
                        <b title={backup.name}>{backup.name}</b>
                        <span>{t(backupSourceLabelKey(backup.source_collection))}</span>
                      </header>
                      <dl>
                        <div>
                          <dt>{t('记录数')}</dt>
                          <dd>{backup.record_count.toLocaleString()}</dd>
                        </div>
                        <div>
                          <dt>{t('向量维度')}</dt>
                          <dd>{backup.dimension ?? t('未知')}</dd>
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
                      <code>{backup.source_collection} · {backup.id}</code>
                    </article>
                  ))}
                </div>
              )}

              {data.staging_leftovers.length > 0 && (
                <div className="reembed-staging">
                  <div>
                    <b>{t('遗留暂存集合')}</b>
                    <p>{t('这些是迁移中断后留下的暂存集合，可以随旧备份一起清理。')}</p>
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
                aria-labelledby="reembed-cleanup-title"
                onSubmit={(event) => void submitCleanup(event)}
              >
                <TriangleAlert size={28} />
                <h3 id="reembed-cleanup-title">{t('清理旧备份')}</h3>
                <p>
                  {t('将永久删除 {{count}} 个备份集合与 {{staging}} 个遗留暂存集合。删除后无法恢复，请确认新的向量检索已经验证通过。', {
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
        </>
      )}
    </Panel>
  );
}
