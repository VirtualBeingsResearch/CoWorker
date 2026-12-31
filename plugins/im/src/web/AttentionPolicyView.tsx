import { DataTable, useConfirm } from '@coworker/ui/patterns'
import { Button, Input, Select, Tag } from '@coworker/ui/primitives'
import type { WebFormatService } from '@coworker/web-contracts'
import { Lock, LockOpen, RotateCcw } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { ImApiClient } from './api.js'
import styles from './im.module.css'
import {
  ATTENTION_MODES,
  normalizeMaxAutoHops,
  type AttentionMode,
  type ImInvite,
  type ImNode,
  type ImRoom,
} from './model.js'
import {
  AuditModal,
  EmptyBox,
  LoadState,
  asRecord,
  attentionModeLabel,
  num,
  roomMembers,
  roomName,
  roomSeq,
  text,
  useAsyncLoad,
  type AsyncLoadResult,
  type TranslateFn,
} from './shared.js'

export default function AttentionPolicyView({
  imApi,
  format,
  t,
  node,
  refreshKey,
}: {
  readonly imApi: ImApiClient
  readonly format: WebFormatService
  readonly t: TranslateFn
  readonly node: AsyncLoadResult<ImNode>
  readonly refreshKey: number
}) {
  const actors = useMemo(() => {
    const identityActors = Array.isArray(node.data?.identity.actors)
      ? (node.data.identity.actors as string[])
      : ['main']
    return [...new Set(['main', ...identityActors])]
  }, [node.data])
  const request = useConfirm()
  const [actor, setActor] = useState('main')
  const data = useAsyncLoad((signal) => imApi.fetchActorAttention(actor, signal), [imApi, actor])
  const invites = useAsyncLoad((signal) => imApi.fetchActorInvites(actor, signal), [imApi, actor])
  const [focusDraft, setFocusDraft] = useState('')
  const [error, setError] = useState('')
  const [auditRoom, setAuditRoom] = useState<ImRoom | null>(null)
  const [auditActor, setAuditActor] = useState(actor)
  const policy = data.data?.policy
  const rooms = data.data?.rooms ?? []

  const refresh = async () => {
    await data.reload()
    await invites.reload()
  }

  useEffect(() => {
    if (refreshKey > 0) void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refreshKey triggers explicit reload
  }, [refreshKey])

  const updatePolicy = async (task: () => Promise<unknown>) => {
    try {
      await task()
      setError('')
      await refresh()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('操作失败'))
    }
  }

  if ((node.loading && !node.data) || (data.loading && !data.data)) {
    return (
      <section className={styles.card}>
        <LoadState t={t} />
      </section>
    )
  }
  if (data.error && !data.data) {
    return (
      <section className={styles.card}>
        <LoadState error={data.error} t={t} onRetry={() => void data.reload()} />
      </section>
    )
  }

  const focus = Array.isArray(policy?.active_focus) ? policy.active_focus : []
  const locks = asRecord(policy?.l0_locks)
  const defaults = asRecord(policy?.channel_defaults)
  const roomRows = rooms.map((room, index) => {
    const key = room.room_id || text(room.channel_key, String(index))
    const lock = asRecord(locks[key])
    const mode = text(lock.mode, text(defaults[key], 'immediate')) as AttentionMode
    return { room, key, mode, locked: Boolean(lock.mode) }
  })
  const versions = Array.isArray(policy?.history_versions)
    ? policy.history_versions
        .map(Number)
        .filter((value) => value > 0)
        .sort((a, b) => b - a)
    : []

  return (
    <>
      <section className={styles.card}>
        <div className={styles.sectionTitle}>
          <div className={styles.sectionTitleCopy}>
            <h2 className={styles.sectionHeading}>{t('注意力与房间策略')}</h2>
            <p className={styles.sectionNote}>
              {t('主体策略、房间路由模式、L0 锁和待处理邀请的只读观测。')}
            </p>
          </div>
        </div>
        <label className={styles.actorSelect}>
          <span>{t('主体')}</span>
          <Select
            value={actor}
            onChange={(value) => {
              setActor(value)
              setAuditActor(value)
            }}
            options={actors.map((value) => ({ value, label: value }))}
          />
        </label>
        <div className={styles.policySummary}>
          <span className={styles.policySummaryCell}>
            <small className={styles.policySummaryLabel}>{t('策略版本')}</small>
            <b className={styles.policySummaryValue}>v{num(policy?.version)}</b>
          </span>
          <span className={styles.policySummaryCell}>
            <small className={styles.policySummaryLabel}>{t('最大自动跳数')}</small>
            <b className={styles.policySummaryValue}>
              {normalizeMaxAutoHops(node.data?.settings.max_auto_hops)} · {t('0 = 无限制')}
            </b>
          </span>
          <span className={styles.policySummaryCell}>
            <small className={styles.policySummaryLabel}>{t('L0 锁')}</small>
            <b className={styles.policySummaryValue}>{Object.keys(locks).length}</b>
          </span>
        </div>
        <div className={styles.focusEdit}>
          <label className={styles.focusField}>
            <span>{t('活跃焦点')}</span>
            <Input
              value={focusDraft}
              onChange={(event) => setFocusDraft(event.target.value)}
              placeholder={t('添加焦点')}
            />
          </label>
          <Button
            size="sm"
            type="button"
            onClick={() => {
              void updatePolicy(() => imApi.saveAttentionFocus(actor, [...focus, focusDraft]))
              setFocusDraft('')
            }}
            disabled={!focusDraft.trim()}
          >
            {t('保存焦点')}
          </Button>
        </div>
        <p className={styles.focusNote}>{t('焦点只更新注意力策略，不修改房间内容。')}</p>
        {focus.length > 0 && (
          <div className={styles.badges}>
            {focus.map((item) => (
              <span className={styles.badgeChip} key={item}>
                {item}
              </span>
            ))}
          </div>
        )}
        {error && <p className={styles.feedbackError}>{error}</p>}
      </section>

      <section className={styles.card}>
        <div className={styles.sectionTitle}>
          <div className={styles.sectionTitleCopy}>
            <h2 className={styles.sectionHeading}>{t('参与的房间与注意力路由')}</h2>
          </div>
        </div>
        {rooms.length ? (
          <DataTable
            label={t('参与的房间与注意力路由')}
            className={styles.table}
            scrollClassName={styles.tableScroll}
            rows={roomRows}
            rowKey={({ key }) => key}
            empty={null}
            columns={[
              {
                id: 'room',
                header: t('房间'),
                cell: ({ room, key }) => (
                  <>
                    <b>{roomName(room) || key}</b>
                    <code>{key}</code>
                  </>
                ),
              },
              {
                id: 'identity',
                header: t('形态 / 角色'),
                cell: ({ room }) => `${text(room.kind, '—')} · ${text(room.role, '—')}`,
              },
              {
                id: 'members',
                header: t('Seq / 成员'),
                cell: ({ room }) => `${roomSeq(room)} · ${roomMembers(room)}`,
              },
              {
                id: 'reachable',
                header: t('可达性'),
                cell: ({ room }) => (
                  <Tag shape="pill" tone={room.reachable === false ? 'neutral' : 'success'} dot>
                    {t(room.reachable === false ? '不可达' : '可达')}
                  </Tag>
                ),
              },
              {
                id: 'mode',
                header: t('注意力模式'),
                cell: ({ key, mode, locked }) =>
                  locked ? (
                    attentionModeLabel(mode, t)
                  ) : (
                    <Select
                      value={mode}
                      onChange={(value) =>
                        void updatePolicy(() =>
                          imApi.setAttentionMode(actor, key, value as AttentionMode),
                        )
                      }
                      options={ATTENTION_MODES.map((value) => ({
                        value,
                        label: attentionModeLabel(value, t),
                      }))}
                    />
                  ),
              },
              {
                id: 'actions',
                header: t('L0 锁与审计'),
                cellProps: () => ({ className: styles.actionsCell }),
                cell: ({ room, key, mode, locked }) => {
                  const member = Boolean(room.role)
                  return (
                    <>
                      <Button
                        variant="outline"
                        size="sm"
                        type="button"
                        onClick={() =>
                          void updatePolicy(() =>
                            imApi.setAttentionLock(actor, key, locked ? null : mode),
                          )
                        }
                      >
                        {locked ? <LockOpen size={13} /> : <Lock size={13} />}
                        {t(locked ? '解除锁定' : 'L0 锁定')}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        type="button"
                        disabled={!member}
                        title={member ? t('只读审计') : t('非成员无法读取 E2EE 内容')}
                        onClick={() => {
                          setAuditActor(actor)
                          setAuditRoom(room)
                        }}
                      >
                        {t('审计')}
                      </Button>
                    </>
                  )
                },
              },
            ]}
          />
        ) : (
          <EmptyBox label={t('当前主体没有可观测的房间。')} />
        )}
      </section>

      <section className={styles.card}>
        <div className={styles.sectionTitle}>
          <div className={styles.sectionTitleCopy}>
            <h2 className={styles.sectionHeading}>{t('待处理的 7 天邀请')}</h2>
          </div>
        </div>
        {invites.loading && !invites.data ? (
          <LoadState t={t} />
        ) : invites.data?.length ? (
          <div className={styles.inviteList}>
            {invites.data.map((invite, index) => (
              <InviteCard
                invite={invite}
                format={format}
                t={t}
                key={text(asRecord(invite.ticket).invite_id, String(index))}
              />
            ))}
          </div>
        ) : (
          <EmptyBox label={t('没有待处理邀请。')} />
        )}
      </section>

      {versions.length > 0 && (
        <section className={styles.card}>
          <div className={styles.sectionTitle}>
            <div className={styles.sectionTitleCopy}>
              <h2 className={styles.sectionHeading}>{t('策略历史与回滚')}</h2>
            </div>
          </div>
          <div className={styles.historyList}>
            {versions.map((version) => (
              <div className={styles.historyRow} key={version}>
                <code className={styles.historyCode}>v{version}</code>
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  disabled={version === num(policy?.version)}
                  onClick={() => {
                    void request({
                      title: t('回滚到策略 v{{version}}？', { version }),
                      tone: 'primary',
                      confirmLabel: t('回滚'),
                      onConfirm: async () => {
                        await updatePolicy(() => imApi.rollbackAttentionPolicy(actor, version))
                      },
                    })
                  }}
                >
                  <RotateCcw size={13} />
                  {t('回滚')}
                </Button>
              </div>
            ))}
          </div>
        </section>
      )}

      {auditRoom && (
        <AuditModal
          imApi={imApi}
          format={format}
          t={t}
          room={auditRoom}
          actor={auditActor}
          actors={actors}
          onActor={setAuditActor}
          onClose={() => setAuditRoom(null)}
        />
      )}
    </>
  )
}

function InviteCard({
  invite,
  format,
  t,
}: {
  readonly invite: ImInvite
  readonly format: WebFormatService
  readonly t: TranslateFn
}) {
  const ticket = asRecord(invite.ticket)
  const note = text(invite.inviter_note)
  return (
    <article className={styles.inviteCard}>
      <b className={styles.inviteTitle}>{text(ticket.room_name, text(ticket.room_id, '—'))}</b>
      <span className={styles.inviteMeta}>
        {text(ticket.room_kind)} · {t('邀请人')}{' '}
        {text(ticket.inviter_actor, text(ticket.inviter_node_id, '—'))}
      </span>
      {note && <p className={styles.inviteNoteText}>{note}</p>}
      <small className={styles.inviteMeta}>
        {t('固定截止时间')} · {ticket.expires_at ? format.dateTime(String(ticket.expires_at)) : '—'}
      </small>
      <span className={styles.readonlyLabel}>{t('只读观测')}</span>
    </article>
  )
}
