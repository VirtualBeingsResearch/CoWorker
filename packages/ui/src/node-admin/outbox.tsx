import { useEffect, useId, useState } from 'react'
import { Button, EmptyState, useToast } from '../primitives/index.js'
import { ConfirmDialog, NoticeBanner } from '../patterns/index.js'
import { adminClass } from './classes.js'
import css from './connectedPeers.module.css'
import type {
  ErrorCode,
  HumanImPeer,
  ImAdminApi,
  OutboxSummary,
  OutboxSummaryPeer,
  Translate,
} from './model.js'
import { errorCode, useOwnedSignal } from './model.js'

/** A human-readable delay for a future retry timestamp. */
function retryDelay(value: string | undefined, t: Translate): string | undefined {
  if (!value) return undefined
  const at = Date.parse(value)
  if (!Number.isFinite(at)) return undefined
  const seconds = Math.max(0, Math.ceil((at - Date.now()) / 1000))
  if (seconds < 60) return t('outbox.delaySeconds', { count: seconds })
  return t('outbox.delayMinutes', { count: Math.ceil(seconds / 60) })
}

function peerDeliveryError(code: OutboxSummaryPeer['lastError'], t: Translate): string | undefined {
  return code ? t(`peers.error.${code}`) : undefined
}

function backlogText(entry: OutboxSummaryPeer, t: Translate): string {
  const retry = retryDelay(entry.nextAttemptAt, t)
  return [
    entry.dmQueued > 0
      ? retry
        ? t('outbox.peer.queuedWithRetry', { count: entry.dmQueued, time: retry })
        : t('outbox.peer.queued', { count: entry.dmQueued })
      : undefined,
    entry.dmFailed > 0 ? t('outbox.peer.failed', { count: entry.dmFailed }) : undefined,
    entry.roomPending > 0 ? t('outbox.peer.room', { count: entry.roomPending }) : undefined,
    entry.relayQueued > 0 ? t('outbox.peer.relay', { count: entry.relayQueued }) : undefined,
    peerDeliveryError(entry.lastError, t),
  ]
    .filter(Boolean)
    .join(' · ')
}

/** Delivery backlog for direct messages, room frames, and relayed frames, with
    immediate-retry and a confirmed cleanup of failed outbound messages. */
export function OutboxPanel({
  api,
  peers,
  t,
  onChanged,
}: {
  api: ImAdminApi
  peers: readonly HumanImPeer[]
  t: Translate
  onChanged: () => void
}) {
  const title = useId()
  const scope = useOwnedSignal()
  const notify = useToast()
  const [summary, setSummary] = useState<OutboxSummary>()
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  const [operation, setOperation] = useState<string>()
  const [error, setError] = useState<ErrorCode>()
  const [confirmDrop, setConfirmDrop] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setFailed(false)
    void api
      .invoke<OutboxSummary>('outbox.summary', {}, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return
        setSummary(next)
        setLoading(false)
      })
      .catch(() => {
        if (controller.signal.aborted) return
        setFailed(true)
        setLoading(false)
      })
    return () => controller.abort()
  }, [api, revision])

  async function flush(nodeId?: string) {
    const signal = scope.current?.signal
    if (!signal || operation) return
    setOperation(nodeId ?? 'all')
    setError(undefined)
    try {
      await api.invoke('outbox.flush', nodeId ? { nodeId } : {}, signal)
      if (signal.aborted) return
      notify({ message: t('outbox.flushTriggered') })
      setRevision((current) => current + 1)
      onChanged()
    } catch (failure) {
      if (!signal.aborted) setError(errorCode(failure))
    } finally {
      if (!signal.aborted) setOperation(undefined)
    }
  }

  async function dropFailed() {
    const signal = scope.current?.signal
    if (!signal || operation) return
    setOperation('drop')
    setError(undefined)
    try {
      const result = await api.invoke<{ removed: number }>('outbox.dropFailed', {}, signal)
      if (signal.aborted) return
      notify({ message: t('outbox.dropped', { count: result.removed ?? 0 }) })
      setConfirmDrop(false)
      setRevision((current) => current + 1)
      onChanged()
    } catch (failure) {
      if (!signal.aborted) setError(errorCode(failure))
    } finally {
      if (!signal.aborted) setOperation(undefined)
    }
  }

  const totals = summary?.totals
  const metrics = [
    { key: 'dmQueued', label: t('outbox.metric.dmQueued'), value: totals?.dmQueued ?? 0 },
    { key: 'dmFailed', label: t('outbox.metric.dmFailed'), value: totals?.dmFailed ?? 0 },
    { key: 'roomPending', label: t('outbox.metric.roomPending'), value: totals?.roomPending ?? 0 },
    { key: 'relayQueued', label: t('outbox.metric.relayQueued'), value: totals?.relayQueued ?? 0 },
  ]
  const backlog = (summary?.byPeer ?? []).filter(
    (entry) => entry.dmQueued + entry.dmFailed + entry.roomPending + entry.relayQueued > 0,
  )

  return (
    <section
      className={adminClass('cwg-card')}
      aria-labelledby={title}
      aria-busy={loading || undefined}
    >
      <div className={css.outbox}>
        <div className={css.outboxHead}>
          <div className={css.heading}>
            <h2 id={title} className={css.title}>
              {t('outbox.title')}
            </h2>
            <p className={css.description}>{t('outbox.help')}</p>
          </div>
          <div className={css.outboxActions}>
            <Button
              size="sm"
              disabled={operation !== undefined || loading}
              onClick={() => void flush()}
            >
              {t(operation === 'all' ? 'outbox.retrying' : 'outbox.retryNow')}
            </Button>
            <Button
              size="sm"
              variant="danger"
              disabled={operation !== undefined || (totals?.dmFailed ?? 0) === 0}
              onClick={() => setConfirmDrop(true)}
            >
              {t('outbox.dropFailed')}
            </Button>
          </div>
        </div>

        {failed && (
          <NoticeBanner
            tone="danger"
            title={t('outbox.loadFailed')}
            actions={
              <Button size="sm" onClick={() => setRevision((current) => current + 1)}>
                {t('refresh')}
              </Button>
            }
          />
        )}

        {loading && !summary && !failed && (
          <p className={css.hint} role="status">
            {t('outbox.loading')}
          </p>
        )}

        {summary && (
          <>
            <div className={css.metrics}>
              {metrics.map(({ key, label, value }) => (
                <div key={key} className={css.metric}>
                  <span className={css.metricValue}>{value}</span>
                  <span className={css.metricLabel}>{label}</span>
                </div>
              ))}
            </div>
            {backlog.length > 0 ? (
              <ul className={css.queue}>
                {backlog.map((entry) => {
                  const name =
                    entry.name ??
                    peers.find((peer) => peer.nodeId === entry.nodeId)?.name ??
                    entry.nodeId
                  return (
                    <li key={entry.nodeId} className={css.queueItem}>
                      <div className={css.queueText}>
                        <strong className={css.queueName}>{name}</strong>
                        <p className={css.nodeId}>
                          <bdi>{entry.nodeId}</bdi>
                        </p>
                        <p className={css.queueMeta}>{backlogText(entry, t)}</p>
                      </div>
                      <div className={css.queueActions}>
                        <Button
                          size="sm"
                          disabled={operation !== undefined}
                          aria-label={t('outbox.retryFor', { name })}
                          onClick={() => void flush(entry.nodeId)}
                        >
                          {t(operation === entry.nodeId ? 'outbox.retrying' : 'outbox.retry')}
                        </Button>
                      </div>
                    </li>
                  )
                })}
              </ul>
            ) : (
              <EmptyState message={t('outbox.empty')} />
            )}
          </>
        )}

        {error && !confirmDrop && (
          <p className={css.error} role="alert">
            {t(`error.${error}`)}
          </p>
        )}
      </div>
      {confirmDrop && (
        <ConfirmDialog
          title={t('outbox.dropTitle')}
          cancelLabel={t('outbox.dropCancel')}
          confirmLabel={t(operation === 'drop' ? 'outbox.dropWorking' : 'outbox.dropConfirm')}
          busy={operation === 'drop'}
          onDismiss={() => {
            if (operation === 'drop') return
            setConfirmDrop(false)
            setError(undefined)
          }}
          onConfirm={() => void dropFailed()}
        >
          <p className={css.hint}>{t('outbox.dropBody')}</p>
          {error && (
            <p className={css.error} role="alert">
              {t(`error.${error}`)}
            </p>
          )}
        </ConfirmDialog>
      )}
    </section>
  )
}
