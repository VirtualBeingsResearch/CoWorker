import { DataTable, useConfirm } from '@coworker/ui/patterns'
import { Button, Input, ProgressBar, Tabs, Tag } from '@coworker/ui/primitives'
import type { WebFormatService } from '@coworker/web-contracts'
import { Check, RotateCcw, Trash2, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { ImApiClient } from './api.js'
import styles from './im.module.css'
import type { ImNode, ImRoom } from './model.js'
import {
  AuditBody,
  EmptyBox,
  LoadState,
  MEGABYTE,
  isLocalMember,
  megabytes,
  megabytesLabel,
  quotaPercent,
  roomIsRetiring,
  roomKindLabel,
  roomMembers,
  roomName,
  roomQuotaBytes,
  roomSeq,
  roomUsedBytes,
  text,
  type AsyncLoadResult,
  type TranslateFn,
} from './shared.js'

const QUOTA_CHIPS = [50, 100, 500] as const

export default function HostedRoomsView({
  imApi,
  format,
  t,
  node,
  rooms,
}: {
  readonly imApi: ImApiClient
  readonly format: WebFormatService
  readonly t: TranslateFn
  readonly node: AsyncLoadResult<ImNode>
  readonly rooms: AsyncLoadResult<ImRoom[]>
  readonly refreshKey: number
}) {
  const actorOptions = Array.isArray(node.data?.identity.actors)
    ? (node.data.identity.actors as string[])
    : ['main']
  const request = useConfirm()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [drawerTab, setDrawerTab] = useState<'quota' | 'audit'>('quota')
  const [actor, setActor] = useState('main')
  const [quotaDrafts, setQuotaDrafts] = useState<Record<string, string>>({})
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const rows = rooms.data ?? []
  const selected = rows.find((room) => room.room_id === selectedId) ?? null

  useEffect(() => {
    if (selectedId && rooms.data && !rooms.data.some((room) => room.room_id === selectedId)) {
      setSelectedId(null)
    }
  }, [rooms.data, selectedId])

  const operate = async (action: () => Promise<unknown>, success: string) => {
    try {
      await action()
      setNotice(success)
      setError('')
      await rooms.reload()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('操作失败'))
      setNotice('')
    }
  }

  const openRoom = (room: ImRoom) => {
    setSelectedId(room.room_id)
    setNotice('')
    setError('')
  }

  if (rooms.loading && !rooms.data) {
    return (
      <section className={styles.card}>
        <LoadState t={t} />
      </section>
    )
  }
  if (rooms.error && !rooms.data) {
    return (
      <section className={styles.card}>
        <LoadState error={rooms.error} t={t} onRetry={() => void rooms.reload()} />
      </section>
    )
  }

  const retiring = rows.filter(roomIsRetiring).length
  const memberRooms = rows.filter(isLocalMember).length
  const usedBytes = rows.reduce((total, room) => total + roomUsedBytes(room), 0)
  const quotaBytes = rows.reduce((total, room) => total + (roomQuotaBytes(room) ?? 0), 0)

  return (
    <div
      className={`${styles.roomsLayout}${selected ? ` ${styles.roomsLayoutOpen}` : ''}`}
      data-drawer={selected ? 'open' : undefined}
    >
      <div className={styles.roomsMain}>
        <section
          className={`${styles.card} ${styles.roomsSummary}`}
          aria-label={t('托管房间与存储')}
        >
          <div className={styles.summaryCell}>
            <span className={styles.summaryLabel}>{t('托管房间')}</span>
            <strong className={styles.summaryValue}>
              {t('{{count}} 个', { count: rows.length })}
            </strong>
            <small className={styles.summaryNote}>
              {rows.length - retiring} {t('正常')} · {retiring} {t('卸任中')}
            </small>
          </div>
          <div className={styles.summaryCell}>
            <span className={styles.summaryLabel}>{t('附件总占用')}</span>
            <strong className={styles.summaryValue}>
              {megabytesLabel(usedBytes)}
              {quotaBytes > 0 ? ` / ${megabytesLabel(quotaBytes)}` : ''}
            </strong>
            <small className={styles.summaryNote}>
              {t('总配额利用率')} {quotaPercent(usedBytes, quotaBytes)}%
            </small>
          </div>
          <div className={styles.summaryCell}>
            <span className={styles.summaryLabel}>{t('可审计房间')}</span>
            <strong className={styles.summaryValue}>
              {memberRooms} / {rows.length}
            </strong>
            <small className={styles.summaryNote}>{t('非成员房间受 E2EE 保护')}</small>
          </div>
        </section>

        <section className={styles.card} aria-label={t('托管房间与存储')}>
          {!selected && (notice || error) && (
            <p className={error ? styles.feedbackError : styles.feedback}>{error || notice}</p>
          )}
          {rows.length ? (
            <div className={styles.roomTable}>
              <DataTable
                label={t('托管房间与存储')}
                className={styles.table}
                scrollClassName={styles.tableScroll}
                rows={rows}
                rowKey={(room) => room.room_id}
                selectedRowKey={selected?.room_id}
                onRowClick={openRoom}
                empty={null}
                columns={[
                  {
                    id: 'room',
                    header: t('房间'),
                    cell: (room) => (
                      <button
                        type="button"
                        className={styles.roomOpen}
                        aria-pressed={selected?.room_id === room.room_id}
                        aria-label={`${roomName(room)} · ${t('托管房间详情')}`}
                        onClick={() => openRoom(room)}
                      >
                        <b className={styles.roomOpenTitle}>{roomName(room)}</b>
                        <code className={styles.roomOpenCode}>{room.room_id}</code>
                      </button>
                    ),
                  },
                  {
                    id: 'kind',
                    header: t('形态'),
                    cell: (room) => <Tag>{roomKindLabel(room, t)}</Tag>,
                  },
                  {
                    id: 'members',
                    header: t('成员'),
                    cell: (room) => roomMembers(room),
                  },
                  {
                    id: 'seq',
                    header: t('消息 seq'),
                    cell: (room) => roomSeq(room).toLocaleString(),
                  },
                  {
                    id: 'storage',
                    header: t('存储占用 / 配额'),
                    cell: (room) => {
                      const used = roomUsedBytes(room)
                      const quota = roomQuotaBytes(room)
                      return (
                        <>
                          <span className={styles.storageValue}>
                            {megabytes(used)}
                            {quota ? ` / ${megabytes(quota)}` : ''} MB
                          </span>
                          {quota && quota > 0 ? (
                            <ProgressBar
                              className={styles.track}
                              size="sm"
                              value={quotaPercent(used, quota)}
                              max={100}
                              tone={
                                quotaPercent(used, quota) >= 90
                                  ? 'danger'
                                  : quotaPercent(used, quota) >= 75
                                    ? 'warning'
                                    : 'accent'
                              }
                              label={t('存储占用 / 配额')}
                              valueText={`${quotaPercent(used, quota)}%`}
                            />
                          ) : null}
                        </>
                      )
                    },
                  },
                  {
                    id: 'status',
                    header: t('托管状态'),
                    cell: (room) =>
                      !isLocalMember(room) ? (
                        <Tag shape="pill" tone="neutral" dot>
                          {t('非成员')} · E2EE
                        </Tag>
                      ) : roomIsRetiring(room) ? (
                        <Tag shape="pill" tone="warning" dot>
                          {t('7 天卸任中')}
                        </Tag>
                      ) : room.archived === true ? (
                        <Tag shape="pill" tone="neutral" dot>
                          {t('已归档')}
                        </Tag>
                      ) : (
                        <Tag shape="pill" tone="success" dot>
                          {t('正常运行')}
                        </Tag>
                      ),
                  },
                ]}
              />
            </div>
          ) : (
            <EmptyBox label={t('当前没有本机托管的房间。')} />
          )}
        </section>
      </div>

      {selected && (
        <RoomInspector
          imApi={imApi}
          format={format}
          t={t}
          room={selected}
          tab={drawerTab}
          onTab={setDrawerTab}
          actor={actor}
          actors={[...new Set(['main', ...actorOptions])]}
          onActor={setActor}
          quotaDraft={quotaDrafts[selected.room_id]}
          onQuotaDraft={(value) =>
            setQuotaDrafts((current) => ({ ...current, [selected.room_id]: value }))
          }
          onSaveQuota={(bytes) =>
            void operate(() => imApi.patchRoomQuota(selected.room_id, bytes), t('配额已更新'))
          }
          onRetire={() => {
            void request({
              title: t('发起 7 天卸任托管通知？'),
              tone: 'danger',
              confirmLabel: t('发起通知'),
              onConfirm: async () => {
                await operate(() => imApi.retireRoom(selected.room_id), t('已发起 7 天卸任通知'))
              },
            })
          }}
          onPurge={() => {
            void request({
              title: t('清理该房间已过期或已卸任的数据？'),
              tone: 'danger',
              confirmLabel: t('清理'),
              onConfirm: async () => {
                await operate(() => imApi.purgeRoom(selected.room_id), t('过期附件块已清理'))
              },
            })
          }}
          onClose={() => setSelectedId(null)}
          notice={notice}
          error={error}
        />
      )}
    </div>
  )
}

function RoomInspector({
  imApi,
  format,
  t,
  room,
  tab,
  onTab,
  actor,
  actors,
  onActor,
  quotaDraft,
  onQuotaDraft,
  onSaveQuota,
  onRetire,
  onPurge,
  onClose,
  notice,
  error,
}: {
  readonly imApi: ImApiClient
  readonly format: WebFormatService
  readonly t: TranslateFn
  readonly room: ImRoom
  readonly tab: 'quota' | 'audit'
  readonly onTab: (next: 'quota' | 'audit') => void
  readonly actor: string
  readonly actors: readonly string[]
  readonly onActor: (actor: string) => void
  readonly quotaDraft: string | undefined
  readonly onQuotaDraft: (value: string) => void
  readonly onSaveQuota: (bytes: number) => void
  readonly onRetire: () => void
  readonly onPurge: () => void
  readonly onClose: () => void
  readonly notice: string
  readonly error: string
}) {
  const used = roomUsedBytes(room)
  const quota = roomQuotaBytes(room) ?? 0
  const percent = quotaPercent(used, quota)
  const draft = quotaDraft ?? String(megabytes(quota))
  const evictionAt = room.eviction_at
  const isMember = room.is_local_member === true

  const saveQuota = () => {
    const megabytesValue = Number(draft)
    if (!Number.isFinite(megabytesValue) || megabytesValue < 0) return
    onSaveQuota(Math.round(megabytesValue * MEGABYTE))
  }

  return (
    <aside className={styles.drawer} aria-label={t('托管房间详情')}>
      <header className={styles.drawerHead}>
        <div>
          <h2 className={styles.drawerTitle}>{roomName(room)}</h2>
          <code className={styles.drawerCode}>{room.room_id}</code>
        </div>
        <button
          type="button"
          className={styles.iconButton}
          aria-label={t('关闭')}
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </header>
      <Tabs
        variant="underline"
        label={t('托管房间详情')}
        value={tab}
        onChange={onTab}
        options={[
          { value: 'quota', label: t('配额与治理') },
          { value: 'audit', label: t('只读审计') },
        ]}
      />
      {tab === 'audit' ? (
        <AuditBody
          imApi={imApi}
          format={format}
          t={t}
          room={room}
          actor={actor}
          actors={actors}
          onActor={onActor}
        />
      ) : (
        <div className={styles.drawerBody}>
          {(notice || error) && (
            <p className={error ? styles.feedbackError : styles.feedback}>{error || notice}</p>
          )}
          <section className={styles.drawerBlock}>
            <h3 className={styles.drawerBlockTitle}>{t('附件配额设置')}</h3>
            <p className={styles.quotaLine}>
              {megabytesLabel(used)} / {quota > 0 ? megabytesLabel(quota) : '—'} ({percent}%)
            </p>
            <ProgressBar
              className={styles.trackWide}
              size="sm"
              value={percent}
              max={100}
              tone={percent >= 90 ? 'danger' : percent >= 75 ? 'warning' : 'accent'}
              label={t('存储占用 / 配额')}
              valueText={`${percent}%`}
            />
            <div className={styles.quotaForm}>
              <label className={styles.quotaInputWrap}>
                <Input
                  type="number"
                  min="0"
                  step="1"
                  aria-label={t('配额 (MB)')}
                  value={draft}
                  onChange={(event) => onQuotaDraft(event.target.value)}
                />
                <span className={styles.quotaUnit}>MB</span>
              </label>
              <Button variant="primary" size="sm" onClick={saveQuota}>
                <Check size={14} />
                {t('保存配额')}
              </Button>
            </div>
            <div className={styles.chips}>
              {QUOTA_CHIPS.map((value) => (
                <button
                  key={value}
                  type="button"
                  className={draft === String(value) ? styles.chipActive : styles.chip}
                  onClick={() => onQuotaDraft(String(value))}
                >
                  {value} MB
                </button>
              ))}
            </div>
          </section>

          <section className={`${styles.drawerBlock} ${styles.drawerInset}`}>
            <h3 className={styles.drawerBlockTitle}>{t('托管与成员信息')}</h3>
            <dl className={styles.kvList}>
              <div className={styles.kvRow}>
                <dt className={styles.kvKey}>{t('房间所有者')}</dt>
                <dd className={styles.kvVal}>{text(room.owner_member_id, '—')}</dd>
              </div>
              <div className={styles.kvRow}>
                <dt className={styles.kvKey}>Host</dt>
                <dd className={styles.kvVal}>
                  <code>{text(room.host_node_id, '—')}</code>
                </dd>
              </div>
              <div className={styles.kvRow}>
                <dt className={styles.kvKey}>{t('本机成员身份')}</dt>
                <dd className={styles.kvVal}>
                  {isMember ? (
                    <span className={styles.memberOk}>
                      {t('是')} · {t('支持只读审计')}
                    </span>
                  ) : (
                    <Tag shape="pill" tone="neutral" dot>
                      {t('非成员')} · E2EE
                    </Tag>
                  )}
                </dd>
              </div>
              {typeof evictionAt === 'string' || typeof evictionAt === 'number' ? (
                <div className={styles.kvRow}>
                  <dt className={styles.kvKey}>{t('卸任截止')}</dt>
                  <dd className={styles.kvVal}>{format.dateTime(evictionAt)}</dd>
                </div>
              ) : null}
            </dl>
          </section>

          <section className={styles.drawerBlock}>
            <h3 className={styles.drawerBlockTitle}>{t('治理操作')}</h3>
            <div className={styles.governanceRow}>
              <div>
                <b className={styles.governanceTitle}>{t('发起 7 天卸任托管')}</b>
                <small className={styles.governanceNote}>
                  {t('通知成员迁移房间；7 天后自动解除托管。')}
                </small>
              </div>
              <Button size="sm" onClick={onRetire}>
                <RotateCcw size={13} />
                {t('卸任托管')}
              </Button>
            </div>
            <div className={styles.governanceRow}>
              <div>
                <b className={styles.governanceTitle}>{t('清理过期附件块')}</b>
                <small className={styles.governanceNote}>
                  {t('回收已经过期或已经卸任的本地附件块。')}
                </small>
              </div>
              <Button variant="danger" size="sm" onClick={onPurge}>
                <Trash2 size={13} />
                {t('清理过期块')}
              </Button>
            </div>
          </section>
        </div>
      )}
    </aside>
  )
}
