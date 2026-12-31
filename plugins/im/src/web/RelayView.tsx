import { DataTable, useConfirm } from '@coworker/ui/patterns'
import { Button } from '@coworker/ui/primitives'
import type { WebFormatService } from '@coworker/web-contracts'
import { RefreshCw, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { ImApiClient } from './api.js'
import styles from './im.module.css'
import {
  EmptyBox,
  KpiCard,
  LoadState,
  asRecord,
  bytesLabel,
  num,
  text,
  useAsyncLoad,
  type TranslateFn,
} from './shared.js'

export default function RelayView({
  imApi,
  format,
  t,
  refreshKey,
}: {
  readonly imApi: ImApiClient
  readonly format: WebFormatService
  readonly t: TranslateFn
  readonly refreshKey: number
}) {
  const relay = useAsyncLoad((signal) => imApi.fetchRelayHealth(signal), [imApi])
  const request = useConfirm()
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    if (refreshKey > 0) void relay.reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refreshKey triggers explicit reload
  }, [refreshKey])

  if (relay.loading && !relay.data) {
    return (
      <section className={styles.card}>
        <LoadState t={t} />
      </section>
    )
  }
  if (relay.error && !relay.data) {
    return (
      <section className={styles.card}>
        <LoadState error={relay.error} t={t} onRetry={() => void relay.reload()} />
      </section>
    )
  }

  const outbox = Array.isArray(relay.data?.health.outbox)
    ? relay.data.health.outbox.map((item, index) => {
        const entry = asRecord(item)
        const frame = asRecord(entry.frame)
        return { key: text(frame.event_id, String(index)), entry, frame }
      })
    : []
  const queued = outbox.filter(({ entry }) => entry.state === 'queued')
  const count = (priority: string) =>
    queued.filter(({ frame }) => frame.priority === priority).length

  const run = async (action: () => Promise<unknown>, message: string) => {
    try {
      await action()
      setNotice(message)
      setError('')
      await relay.reload()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('操作失败'))
      setNotice('')
    }
  }

  return (
    <section className={styles.card}>
      <div className={styles.sectionTitle}>
        <div className={styles.sectionTitleCopy}>
          <h2 className={styles.sectionHeading}>{t('中继健康与队列')}</h2>
          <p className={styles.sectionNote}>
            {t(
              '按协议优先级观察待发送队列；control TTL 24 小时，chat TTL 10 分钟，blob 由 ACK 驱动并支持续传。',
            )}
          </p>
        </div>
      </div>
      <div className={styles.kpiGrid}>
        <KpiCard label="control" note={t('24 小时 TTL')} value={count('control')} />
        <KpiCard label="chat" note={t('10 分钟 TTL')} value={count('chat')} />
        <KpiCard label="blob" note={t('可续传 · ACK 驱动')} value={count('blob')} />
        <KpiCard
          label={t('附件占用')}
          note={t('密文分块存储')}
          value={bytesLabel(num(relay.data?.attachment_bytes))}
        />
      </div>
      {(notice || error) && (
        <p className={error ? styles.feedbackError : styles.feedback}>{error || notice}</p>
      )}
      <div className={styles.opsActions}>
        <Button
          variant="primary"
          size="sm"
          onClick={() => void run(imApi.flushOutbox, t('Outbox 已冲刷'))}
        >
          <RefreshCw size={14} />
          {t('冲刷 Outbox')}
        </Button>
        <Button
          variant="danger"
          size="sm"
          onClick={() => {
            void request({
              title: t('丢弃所有过期的 chat 队列项？'),
              tone: 'danger',
              confirmLabel: t('丢弃过期 chat'),
              onConfirm: async () => {
                await run(imApi.dropExpiredChat, t('过期 chat 队列已丢弃'))
              },
            })
          }}
        >
          <Trash2 size={14} />
          {t('丢弃过期 chat')}
        </Button>
      </div>
      <h3 className={styles.subheading}>{t('队列路由明细')}</h3>
      {outbox.length ? (
        <DataTable
          label={t('队列路由明细')}
          className={styles.table}
          scrollClassName={styles.tableScroll}
          rows={outbox}
          rowKey={({ key }) => key}
          empty={null}
          columns={[
            {
              id: 'priority',
              header: t('优先级'),
              cell: ({ frame }) => text(frame.priority, '—'),
            },
            {
              id: 'targets',
              header: t('目标节点'),
              cell: ({ frame }) =>
                Array.isArray(frame.target_node_ids)
                  ? frame.target_node_ids.map(String).join(', ')
                  : '—',
            },
            { id: 'state', header: t('状态'), cell: ({ entry }) => text(entry.state, '—') },
            { id: 'attempts', header: t('尝试次数'), cell: ({ entry }) => num(entry.attempts) },
            {
              id: 'retry',
              header: t('下次重试'),
              cell: ({ entry }) =>
                entry.next_retry_at ? format.dateTime(String(entry.next_retry_at)) : '—',
            },
            {
              id: 'expires',
              header: t('有效期'),
              cell: ({ entry }) =>
                entry.expires_at ? format.dateTime(String(entry.expires_at)) : t('ACK 驱动'),
            },
          ]}
        />
      ) : (
        <EmptyBox label={t('Outbox 当前为空。')} />
      )}
    </section>
  )
}
