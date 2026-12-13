import { useMemo, useState, type FormEvent } from 'react'
import {
  Activity,
  Check,
  Clipboard,
  Database,
  Lock,
  LockOpen,
  Network,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react'
import { formatDateTime } from '../../lib/dateTime'
import { t } from '../../i18n/admin'
import { Empty, Field, Loading, Panel, TabBar, useLoad, useUrlTab } from '../primitives'
import { DataTable } from '@coworker/ui/patterns'
import { Button, Modal, Select } from '@coworker/ui/primitives'
import { InspectorHeader } from '@coworker/ui/patterns'
import {
  addPeer,
  deletePeer,
  dropExpiredChat,
  fetchActorAttention,
  fetchActorInvites,
  fetchImNode,
  fetchPairingBundle,
  fetchPeers,
  fetchRelayHealth,
  fetchRoomAudit,
  fetchRooms,
  flushOutbox,
  patchImSettings,
  patchPeer,
  patchRoomQuota,
  purgeRoom,
  retireRoom,
  rollbackAttentionPolicy,
  saveAttentionFocus,
  setAttentionLock,
  setAttentionMode,
} from './api'
import {
  ATTENTION_MODES,
  normalizeMaxAutoHops,
  type AttentionMode,
  type ImInvite,
  type ImRoom,
} from './model'
import './attention-controls.css'
import './node-operations.css'
import './operations-table.css'
import './relay-health.css'
import './room-policy.css'
import './actor-picker.css'
import './room-audit.css'

type OpsView = 'network' | 'rooms' | 'relay' | 'attention'
const OPS_VIEWS: readonly OpsView[] = ['network', 'rooms', 'relay', 'attention']
const VIEW_ITEMS = [
  { id: 'network' as const, label: 'IM 网络与好友', icon: Network },
  { id: 'rooms' as const, label: '托管房间与存储', icon: Database },
  { id: 'relay' as const, label: '中继健康与队列', icon: Activity },
  { id: 'attention' as const, label: '注意力与房间策略', icon: ShieldCheck },
]
const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
const text = (value: unknown, fallback = '') => (typeof value === 'string' ? value : fallback)
const number = (value: unknown) => (Number.isFinite(Number(value)) ? Number(value) : 0)
const bytesLabel = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(2)} MB`
const attentionModeLabel = (mode: AttentionMode) =>
  t(
    mode === 'immediate'
      ? '立即'
      : mode === 'digest'
        ? '摘要'
        : mode === 'badge'
          ? '徽章'
          : '提及或徽章',
  )

export function AttentionRoomsPage({ hostName: _hostName }: { hostName: string }) {
  const [view, setView] = useUrlTab<OpsView>('im_ops_view', OPS_VIEWS, 'network')
  return (
    <div className="attention-rooms-page page-stack">
      <section className="attention-page-hero">
        <div className="attention-hero-copy">
          <p className="eyebrow">{t('IM 节点运维')}</p>
          <h2>{t('网络、托管、中继与注意力策略')}</h2>
          <p>{t('只观察和管理本机节点。房间内容仅在本节点是成员时可审计，且始终只读。')}</p>
        </div>
        <div className="attention-hero-mark" aria-hidden="true">
          <Network size={30} />
          <i />
          <i />
        </div>
      </section>
      <TabBar label={t('IM 运维视图')} value={view} onChange={setView} items={VIEW_ITEMS} />
      {view === 'network' && <NetworkPeersView />}
      {view === 'rooms' && <HostedRoomsView />}
      {view === 'relay' && <RelayView />}
      {view === 'attention' && <AttentionPolicyView />}
    </div>
  )
}

function NetworkPeersView() {
  const node = useLoad(fetchImNode, [])
  const peerList = useLoad(fetchPeers, [])
  const pairing = useLoad(fetchPairingBundle, [])
  const [bundle, setBundle] = useState('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [peerError, setPeerError] = useState('')
  const [busyPeers, setBusyPeers] = useState<ReadonlySet<string>>(() => new Set())
  const operatePeer = async (nodeId: string, task: () => Promise<unknown>) => {
    setBusyPeers((current) => new Set(current).add(nodeId))
    try {
      await task()
      await peerList.reload()
      setPeerError('')
    } catch (cause) {
      setPeerError(cause instanceof Error ? cause.message : t('操作失败'))
    } finally {
      setBusyPeers((current) => {
        const next = new Set(current)
        next.delete(nodeId)
        return next
      })
    }
  }
  const settings = node.data?.settings
  const update = async (patch: Record<string, unknown>) => {
    try {
      await patchImSettings(patch)
      await node.reload()
      setError('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('保存失败'))
    }
  }
  const copyBundle = async () => {
    try {
      await navigator.clipboard.writeText(pairing.data?.pairing_code || '')
      setNotice(t('配对包已复制'))
    } catch {
      setError(t('无法访问剪贴板，请手动复制。'))
    }
  }
  const submitPeer = async (event: FormEvent) => {
    event.preventDefault()
    try {
      await addPeer(bundle.trim())
      setBundle('')
      setNotice(t('好友节点已添加'))
      setPeerError('')
      await peerList.reload()
    } catch (cause) {
      setPeerError(cause instanceof Error ? cause.message : t('添加好友失败'))
    }
  }
  if (node.loading && !node.data) return <Loading />
  if (node.error && !node.data) return <Loading error={node.error} />
  const identity: Record<string, unknown> = node.data?.identity || {}
  return (
    <>
      <Panel
        title={t('本机节点')}
        note={t('公开身份与可配对能力摘要。')}
        action={
          <button
            className="ghost mini"
            onClick={() => {
              void node.reload()
              void pairing.reload()
            }}
          >
            <RefreshCw size={14} />
            {t('刷新')}
          </button>
        }
      >
        <div className="im-node-summary">
          <div>
            <small>{t('节点 ID')}</small>
            <code>{text(identity.node_id, '—')}</code>
          </div>
          <div>
            <small>{t('名称')}</small>
            <b>{node.data?.name || '—'}</b>
          </div>
          <div>
            <small>{t('公钥')}</small>
            <code>{text(identity.public_key, '—')}</code>
          </div>
          <div>
            <small>{t('能力')}</small>
            <div className="im-badges">
              {(['participant', 'relay', 'host'] as const)
                .filter((key) => settings?.capabilities?.[key])
                .map((key) => (
                  <span key={key}>
                    {t(key === 'participant' ? 'Participant' : key === 'relay' ? 'Relay' : 'Host')}
                  </span>
                ))}
            </div>
          </div>
        </div>
        <div className="im-pairing">
          <Field label={t('Pairing Bundle')} hint={t('使用节点配对包建立直接好友关系。')}>
            <textarea readOnly rows={3} value={pairing.data?.pairing_code || ''} />
          </Field>
          <button
            className="ghost mini"
            type="button"
            onClick={() => void copyBundle()}
            disabled={!pairing.data?.pairing_code}
          >
            <Clipboard size={14} />
            {t('复制配对包')}
          </button>
        </div>
      </Panel>
      <Panel title={t('全局节点策略')} note={t('这些设置适用于整个 CoWorker 节点。')}>
        <div className="im-switch-grid">
          <SwitchCard
            label={t('允许好友直接拉入房间')}
            note={t('关闭后直拉请求会降级为 7 天邀请。')}
            checked={settings?.allow_auto_join_rooms === true}
            disabled={!settings}
            onChange={(value) => void update({ allow_auto_join_rooms: value })}
          />
          <SwitchCard
            label={t('允许中继转发')}
            note={
              settings?.relay_locked
                ? t('已由 L0 人类锁定。')
                : t('控制本节点是否为好友转发加密帧。')
            }
            checked={settings?.allow_relay === true}
            disabled={!settings || settings.relay_locked}
            onChange={(value) => void update({ allow_relay: value })}
          />
          <div className="im-switch-card im-lock-card">
            <span>
              <b>{t('L0 中继锁')}</b>
              <small>{t('锁定后 Agent 不能通过 im:control 修改中继开关。')}</small>
            </span>
            <button
              type="button"
              className="ghost mini"
              disabled={!settings}
              onClick={() => void update({ relay_locked: !settings?.relay_locked })}
            >
              {settings?.relay_locked ? <LockOpen size={14} /> : <Lock size={14} />}
              {t(settings?.relay_locked ? '解除锁定' : '锁定中继')}
            </button>
          </div>
          <SwitchCard
            label={t('允许托管房间')}
            note={t('对应节点能力 capabilities.host。')}
            checked={settings?.capabilities.host === true}
            disabled={!settings}
            onChange={(value) => void update({ capabilities: { host: value } })}
          />
          <div className="im-switch-card">
            <span>
              <b>{t('参与者能力')}</b>
              <small>{t('Host 能力启用时服务端会自动启用 Participant。')}</small>
            </span>
            <span className="im-status-chip">
              {settings?.capabilities.participant ? t('启用') : t('停用')}
            </span>
          </div>
        </div>
        {(notice || error) && (
          <p className={error ? 'im-feedback error' : 'im-feedback'}>{error || notice}</p>
        )}
      </Panel>
      <Panel
        title={t('直接好友')}
        note={t('添加使用 Pairing Bundle；每个好友仅提供中继转发开关。')}
        action={
          <button
            className="ghost mini"
            onClick={() => void peerList.reload()}
            disabled={peerList.loading}
          >
            <RefreshCw size={14} />
            {t('刷新好友')}
          </button>
        }
      >
        <form className="im-peer-add" onSubmit={submitPeer}>
          <label>
            <span>{t('粘贴 Pairing Bundle')}</span>
            <input
              value={bundle}
              onChange={(event) => setBundle(event.target.value)}
              placeholder={t('粘贴配对包')}
            />
          </label>
          <button className="primary mini" disabled={!bundle.trim()}>
            {t('添加好友')}
          </button>
        </form>
        {peerError && <p className="im-feedback error">{peerError}</p>}
        {peerList.loading && !peerList.data ? (
          <Loading />
        ) : peerList.error && !peerList.data ? (
          <Loading error={peerList.error} />
        ) : peerList.data?.length ? (
          <DataTable
            label={t('直接好友')}
            className="im-table"
            scrollClassName="im-table-scroll"
            rows={peerList.data}
            rowKey={(peer) => peer.node_id}
            empty={null}
            columns={[
              {
                id: 'node',
                header: t('节点'),
                cell: (peer) => (
                  <>
                    <b>{text(peer.display_name, text(peer.name, peer.node_id.slice(0, 12)))}</b>
                    <code title={peer.node_id}>{peer.node_id.slice(0, 15)}</code>
                  </>
                ),
              },
              {
                id: 'endpoints',
                header: t('端点'),
                cell: (peer) =>
                  Array.isArray(peer.endpoints) ? peer.endpoints.join(', ') : text(peer.endpoint, '—'),
                cellProps: () => ({ className: 'im-wrap' }),
              },
              {
                id: 'reachable',
                header: t('连通性'),
                cell: (peer) => (
                  <span className={'im-state ' + (peer.online ? 'online' : 'offline')}>
                    {t(peer.online ? '可达' : '不可达')}
                  </span>
                ),
              },
              { id: 'enabled', header: t('状态'), cell: (peer) => t(peer.enabled ? '已启用' : '已停用') },
              {
                id: 'relay',
                header: t('允许中继'),
                cell: (peer) => (
                  <input
                    aria-label={t('允许好友中继')}
                    type="checkbox"
                    checked={peer.allow_relay === true}
                    disabled={busyPeers.has(peer.node_id)}
                    onChange={(event) => {
                      const allow_relay = event.target.checked
                      void operatePeer(peer.node_id, () => patchPeer(peer.node_id, { allow_relay }))
                    }}
                  />
                ),
              },
              {
                id: 'actions',
                header: t('操作'),
                cell: (peer) => (
                  <button
                    className="danger-outline mini"
                    type="button"
                    disabled={busyPeers.has(peer.node_id)}
                    onClick={() => {
                      if (window.confirm(t('移除这个好友节点？')))
                        void operatePeer(peer.node_id, () => deletePeer(peer.node_id))
                    }}
                  >
                    <Trash2 size={13} />
                    {t('移除')}
                  </button>
                ),
              },
            ]}
          />
        ) : (
          <Empty text={t('还没有直接好友节点。')} />
        )}
      </Panel>
    </>
  )
}
function SwitchCard({
  label,
  note,
  checked,
  disabled,
  onChange,
}: {
  label: string
  note: string
  checked: boolean
  disabled?: boolean
  onChange: (value: boolean) => void
}) {
  return (
    <label className="im-switch-card">
      <span>
        <b>{label}</b>
        <small>{note}</small>
      </span>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  )
}

function HostedRoomsView() {
  const rooms = useLoad(fetchRooms, [])
  const node = useLoad(fetchImNode, [])
  const actorOptions = Array.isArray(node.data?.identity.actors)
    ? (node.data.identity.actors as string[])
    : ['main']
  const [auditRoom, setAuditRoom] = useState<ImRoom | null>(null)
  const [actor, setActor] = useState('main')
  const [quotaDrafts, setQuotaDrafts] = useState<Record<string, string>>({})
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  if (rooms.loading && !rooms.data) return <Loading />
  if (rooms.error && !rooms.data) return <Loading error={rooms.error} />
  const rows = rooms.data || []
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
  return (
    <>
      <Panel
        title={t('托管房间与存储')}
        note={t('服务端 rooms 列表返回本机托管资源及其存储、序列和迁移状态。')}
        action={
          <button className="ghost mini" onClick={() => void rooms.reload()}>
            <RefreshCw size={14} />
            {t('刷新房间')}
          </button>
        }
      >
        {(notice || error) && (
          <p className={error ? 'im-feedback error' : 'im-feedback'}>{error || notice}</p>
        )}
        <label className="im-actor-select">
          <span>{t('审计主体')}</span>
          <Select
            value={actor}
            onChange={setActor}
            options={[...new Set(['main', ...actorOptions])].map((value) => ({
              value,
              label: value,
            }))}
          />
        </label>
        {rows.length ? (
          <DataTable
            label={t('托管房间与存储')}
            className="im-table"
            scrollClassName="im-table-scroll"
            rows={rows}
            rowKey={(room) => room.room_id}
            empty={null}
            columns={[
              {
                id: 'room',
                header: t('房间'),
                cell: (room) => (
                  <>
                    <b>{text(room.name, room.room_id)}</b>
                    <code>{room.room_id}</code>
                  </>
                ),
              },
              {
                id: 'identity',
                header: t('形态 / 身份'),
                cell: (room) => (
                  <>
                    <span className="im-kind">{text(room.kind, '—')}</span>
                    <small>
                      {room.owner_member_id
                        ? `${t('房间所有者')}: ${text(room.owner_member_id)}`
                        : ''}
                      {room.host_node_id
                        ? ` · ${t('Host')}: ${text(room.host_node_id).slice(0, 15)}`
                        : ''}
                    </small>
                  </>
                ),
              },
              {
                id: 'members',
                header: t('成员'),
                cell: (room) =>
                  number(room.member_count || (Array.isArray(room.members) ? room.members.length : 0)),
              },
              {
                id: 'seq',
                header: t('消息 seq'),
                cell: (room) => number(room.latest_seq || room.seq),
              },
              {
                id: 'quota',
                header: t('附件占用 / 配额'),
                cell: (room) => (
                  <>
                    {bytesLabel(number(room.attachment_bytes))}
                    <small>
                      {t('已用')} /{' '}
                      {room.quota_bytes == null ? '—' : bytesLabel(number(room.quota_bytes))}
                    </small>
                    <div className="im-quota-edit">
                      <input
                        aria-label={t('配额字节')}
                        type="number"
                        min="0"
                        value={quotaDrafts[room.room_id] ?? String(number(room.quota_bytes))}
                        onChange={(event) =>
                          setQuotaDrafts((current) => ({
                            ...current,
                            [room.room_id]: event.target.value,
                          }))
                        }
                      />
                      <button
                        className="ghost mini"
                        type="button"
                        onClick={() =>
                          void operate(
                            () =>
                              patchRoomQuota(
                                room.room_id,
                                Number(quotaDrafts[room.room_id] ?? room.quota_bytes),
                              ),
                            t('配额已更新'),
                          )
                        }
                      >
                        <Check size={13} />
                        {t('设置配额')}
                      </button>
                    </div>
                  </>
                ),
              },
              {
                id: 'migration',
                header: t('迁移 / 卸任'),
                cell: (room) => {
                  const migration = asRecord(room.migration)
                  const evictionAt = text(room.eviction_at)
                  return (
                    <>
                      {migration.new_host_node_id ? (
                        <span>
                          {t('迁移中')} · {text(migration.new_host_node_id)}
                        </span>
                      ) : (
                        <span>{t('无待迁移路由')}</span>
                      )}
                      {evictionAt && (
                        <small>
                          {t('卸任截止')} · {formatDateTime(evictionAt)}
                        </small>
                      )}
                    </>
                  )
                },
              },
              {
                id: 'actions',
                header: t('操作'),
                cellProps: () => ({ className: 'im-actions' }),
                cell: (room) => {
                  const isMember = room.is_local_member === true
                  return (
                    <>
                      <button
                        className="ghost mini"
                        type="button"
                        disabled={!isMember}
                        title={isMember ? t('只读审计') : t('非成员无法读取 E2EE 内容')}
                        onClick={() => setAuditRoom(room)}
                      >
                        {t('审计')}
                      </button>
                      <button
                        className="ghost mini"
                        type="button"
                        onClick={() => {
                          if (window.confirm(t('发起 7 天卸任托管通知？')))
                            void operate(() => retireRoom(room.room_id), t('已发起 7 天卸任通知'))
                        }}
                      >
                        <RotateCcw size={13} />
                        {t('卸任托管')}
                      </button>
                      <button
                        className="danger-outline mini"
                        type="button"
                        onClick={() => {
                          if (window.confirm(t('清理该房间已过期或已卸任的数据？')))
                            void operate(() => purgeRoom(room.room_id), t('过期附件块已清理'))
                        }}
                      >
                        <Trash2 size={13} />
                        {t('清理过期块')}
                      </button>
                      {!isMember && (
                        <small className="im-e2ee-notice">
                          {t('本机不是房间成员：内容受 E2EE 保护，无法读取。')}
                        </small>
                      )}
                    </>
                  )
                },
              },
            ]}
          />
        ) : (
          <Empty text={t('当前没有本机托管的房间。')} />
        )}
      </Panel>
      {auditRoom && (
        <AuditDrawer
          room={auditRoom}
          actor={actor}
          actors={actorOptions}
          onActor={setActor}
          onClose={() => setAuditRoom(null)}
        />
      )}
    </>
  )
}

function AuditDrawer({
  room,
  actor,
  actors,
  onActor,
  onClose,
}: {
  room: ImRoom
  actor: string
  actors: readonly string[]
  onActor: (actor: string) => void
  onClose: () => void
}) {
  const audit = useLoad(() => fetchRoomAudit(room.room_id, actor), [room.room_id, actor])
  const roomView = audit.data || {}
  const messages = Array.isArray(roomView.messages) ? roomView.messages.map(asRecord) : []
  const actorList = [...new Set([actor, ...actors])]
  return (
    <Modal
      className="im-audit-drawer"
      dismissOnBackdrop
      onDismiss={onClose}
      aria-label={t('只读 Transcript Audit')}
    >
      <InspectorHeader
        eyebrow={t('只读 Transcript Audit')}
        title={text(room.name, room.room_id)}
        description={t('严格只读审计；Admin 不提供发言或消息修改操作。')}
        close={<Button variant="ghost" size="sm" aria-label={t('关闭')} onClick={onClose}><X size={16} /></Button>}
      />
      <label className="im-actor-select">
        <span>{t('审计主体')}</span>
        <Select
          value={actor}
          onChange={onActor}
          options={actorList.map((value) => ({ value, label: value }))}
        />
      </label>
      <div className="im-audit-boundary">
        <Lock size={14} />
        {t('本机成员身份通过 actor 参数校验；内容为端到端加密审计副本。')}
      </div>
      {audit.loading && !audit.data ? (
        <Loading />
      ) : audit.error && !audit.data ? (
        <Loading error={audit.error} />
      ) : messages.length ? (
        <div className="im-audit-messages">
          {messages.map((message, index) => (
            <article key={text(message.message_id, String(index))}>
              <header>
                <b>
                  {text(
                    message.speaker_name,
                    text(message.speaker_actor, text(message.speaker_node_id)),
                  )}
                </b>
                <code>seq {number(message.seq)}</code>
                <time>{message.created_at ? formatDateTime(String(message.created_at)) : '—'}</time>
              </header>
              <p>{text(message.content, '')}</p>
            </article>
          ))}
        </div>
      ) : (
        <Empty text={t('没有可审计的消息。')} />
      )}
    </Modal>
  )
}

function RelayView() {
  const relay = useLoad(fetchRelayHealth, [])
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  if (relay.loading && !relay.data) return <Loading />
  if (relay.error && !relay.data) return <Loading error={relay.error} />
  const outbox = Array.isArray(relay.data?.health.outbox)
    ? relay.data.health.outbox.map((item, index) => {
        const entry = asRecord(item)
        const frame = asRecord(entry.frame)
        return { key: text(frame.event_id, String(index)), entry, frame }
      })
    : []
  const queued = outbox.filter(({ entry }) => entry.state === 'queued')
  const count = (priority: string) => queued.filter(({ frame }) => frame.priority === priority).length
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
    <>
      <Panel
        title={t('中继健康与队列')}
        note={t(
          '按协议优先级观察待发送队列；control TTL 24 小时，chat TTL 10 分钟，blob 由 ACK 驱动并支持续传。',
        )}
        action={
          <button className="ghost mini" onClick={() => void relay.reload()}>
            <RefreshCw size={14} />
            {t('刷新队列')}
          </button>
        }
      >
        <div className="im-kpi-grid">
          <Kpi label="control" note={t('24 小时 TTL')} value={count('control')} />
          <Kpi label="chat" note={t('10 分钟 TTL')} value={count('chat')} />
          <Kpi label="blob" note={t('可续传 · ACK 驱动')} value={count('blob')} />
          <Kpi
            label={t('附件占用')}
            note={t('密文分块存储')}
            value={bytesLabel(number(relay.data?.attachment_bytes))}
          />
        </div>
        {(notice || error) && (
          <p className={error ? 'im-feedback error' : 'im-feedback'}>{error || notice}</p>
        )}
        <div className="im-ops-actions">
          <button
            className="primary mini"
            type="button"
            onClick={() => void run(flushOutbox, t('Outbox 已冲刷'))}
          >
            <RefreshCw size={14} />
            {t('冲刷 Outbox')}
          </button>
          <button
            className="danger-outline mini"
            type="button"
            onClick={() => {
              if (window.confirm(t('丢弃所有过期的 chat 队列项？')))
                void run(dropExpiredChat, t('过期 chat 队列已丢弃'))
            }}
          >
            <Trash2 size={14} />
            {t('丢弃过期 chat')}
          </button>
        </div>
        <h3 className="im-subheading">{t('队列路由明细')}</h3>
        {outbox.length ? (
          <DataTable
            label={t('队列路由明细')}
            className="im-table"
            scrollClassName="im-table-scroll"
            rows={outbox}
            rowKey={({ key }) => key}
            empty={null}
            columns={[
              { id: 'priority', header: t('优先级'), cell: ({ frame }) => text(frame.priority, '—') },
              {
                id: 'targets',
                header: t('目标节点'),
                cell: ({ frame }) =>
                  Array.isArray(frame.target_node_ids)
                    ? (frame.target_node_ids as unknown[]).map(String).join(', ')
                    : '—',
              },
              { id: 'state', header: t('状态'), cell: ({ entry }) => text(entry.state, '—') },
              { id: 'attempts', header: t('尝试次数'), cell: ({ entry }) => number(entry.attempts) },
              {
                id: 'retry',
                header: t('下次重试'),
                cell: ({ entry }) =>
                  entry.next_retry_at ? formatDateTime(String(entry.next_retry_at)) : '—',
              },
              {
                id: 'expires',
                header: t('有效期'),
                cell: ({ entry }) =>
                  entry.expires_at ? formatDateTime(String(entry.expires_at)) : t('ACK 驱动'),
              },
            ]}
          />
        ) : (
          <Empty text={t('Outbox 当前为空。')} />
        )}
      </Panel>
    </>
  )
}
function Kpi({ label, note, value }: { label: string; note: string; value: string | number }) {
  return (
    <article className="im-kpi">
      <small>{label}</small>
      <b>{value}</b>
      <span>{note}</span>
    </article>
  )
}

function AttentionPolicyView() {
  const node = useLoad(fetchImNode, [])
  const actors = useMemo(() => {
    const identityActors = Array.isArray(node.data?.identity.actors)
      ? (node.data.identity.actors as string[])
      : ['main']
    return [...new Set(['main', ...identityActors])]
  }, [node.data])
  const [actor, setActor] = useState('main')
  const data = useLoad(() => fetchActorAttention(actor), [actor])
  const invites = useLoad(() => fetchActorInvites(actor), [actor])
  const [focusDraft, setFocusDraft] = useState('')
  const [error, setError] = useState('')
  const [auditRoom, setAuditRoom] = useState<ImRoom | null>(null)
  const [auditActor, setAuditActor] = useState(actor)
  const policy = data.data?.policy
  const rooms = data.data?.rooms || []
  const refresh = async () => {
    await data.reload()
    await invites.reload()
  }
  const updatePolicy = async (task: () => Promise<unknown>) => {
    try {
      await task()
      setError('')
      await refresh()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('操作失败'))
    }
  }
  if (node.loading && !node.data) return <Loading />
  if (data.loading && !data.data) return <Loading />
  if (data.error && !data.data) return <Loading error={data.error} />
  const focus = Array.isArray(policy?.active_focus) ? (policy.active_focus as string[]) : []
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
      <Panel
        title={t('注意力与房间策略')}
        note={t('主体策略、房间路由模式、L0 锁和待处理邀请的只读观测。')}
        action={
          <button className="ghost mini" onClick={() => void refresh()}>
            <RefreshCw size={14} />
            {t('刷新策略')}
          </button>
        }
      >
        <label className="im-actor-select">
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
        <div className="im-policy-summary">
          <span>
            <small>{t('策略版本')}</small>
            <b>v{number(policy?.version)}</b>
          </span>
          <span>
            <small>{t('最大自动跳数')}</small>
            <b>
              {normalizeMaxAutoHops(node.data?.settings.max_auto_hops)} · {t('0 = 无限制')}
            </b>
          </span>
          <span>
            <small>{t('L0 锁')}</small>
            <b>{Object.keys(locks).length}</b>
          </span>
        </div>
        <div className="im-focus-edit">
          <Field label={t('活跃焦点')} hint={t('焦点只更新注意力策略，不修改房间内容。')}>
            <input
              value={focusDraft}
              onChange={(event) => setFocusDraft(event.target.value)}
              placeholder={t('添加焦点')}
            />
          </Field>
          <button
            className="ghost mini"
            type="button"
            onClick={() =>
              void updatePolicy(() => saveAttentionFocus(actor, [...focus, focusDraft]))
            }
            disabled={!focusDraft.trim()}
          >
            {t('保存焦点')}
          </button>
        </div>
        {focus.length > 0 && (
          <div className="im-badges">
            {focus.map((item) => (
              <span key={item}>{item}</span>
            ))}
          </div>
        )}
        {error && <p className="im-feedback error">{error}</p>}
        <h3 className="im-subheading">{t('参与的房间与注意力路由')}</h3>
        {rooms.length ? (
          <DataTable
            label={t('参与的房间与注意力路由')}
            className="im-table"
            scrollClassName="im-table-scroll"
            rows={roomRows}
            rowKey={({ key }) => key}
            empty={null}
            columns={[
              {
                id: 'room',
                header: t('房间'),
                cell: ({ room, key }) => (
                  <>
                    <b>{text(room.name, key)}</b>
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
                cell: ({ room }) => `${number(room.latest_seq)} · ${number(room.member_count)}`,
              },
              {
                id: 'reachable',
                header: t('可达性'),
                cell: ({ room }) => t(room.reachable === false ? '不可达' : '可达'),
              },
              {
                id: 'mode',
                header: t('注意力模式'),
                cell: ({ key, mode, locked }) =>
                  locked ? (
                    attentionModeLabel(mode)
                  ) : (
                    <Select
                      value={mode}
                      onChange={(value) =>
                        void updatePolicy(() => setAttentionMode(actor, key, value as AttentionMode))
                      }
                      options={ATTENTION_MODES.map((value) => ({
                        value,
                        label: attentionModeLabel(value),
                      }))}
                    />
                  ),
              },
              {
                id: 'actions',
                header: t('L0 锁与审计'),
                cellProps: () => ({ className: 'im-actions' }),
                cell: ({ room, key, mode, locked }) => {
                  const member = Boolean(room.role)
                  return (
                    <>
                      <button
                        className="ghost mini"
                        type="button"
                        onClick={() =>
                          void updatePolicy(() => setAttentionLock(actor, key, locked ? null : mode))
                        }
                      >
                        {locked ? <LockOpen size={13} /> : <Lock size={13} />}
                        {t(locked ? '解除锁定' : 'L0 锁定')}
                      </button>
                      <button
                        className="ghost mini"
                        type="button"
                        disabled={!member}
                        title={member ? t('只读审计') : t('非成员无法读取 E2EE 内容')}
                        onClick={() => {
                          setAuditActor(actor)
                          setAuditRoom(room)
                        }}
                      >
                        {t('审计')}
                      </button>
                    </>
                  )
                },
              },
            ]}
          />
        ) : (
          <Empty text={t('当前主体没有可观测的房间。')} />
        )}
        <h3 className="im-subheading">{t('待处理的 7 天邀请')}</h3>
        {invites.loading && !invites.data ? (
          <Loading />
        ) : invites.data?.length ? (
          <div className="im-invite-list">
            {invites.data.map((invite, index) => (
              <InviteCard
                invite={invite}
                key={text(asRecord(invite.ticket).invite_id, String(index))}
              />
            ))}
          </div>
        ) : (
          <Empty text={t('没有待处理邀请。')} />
        )}
        <h3 className="im-subheading">{t('策略历史与回滚')}</h3>
        <div className="im-history-list">
          {versions.map((version) => (
            <div key={version}>
              <code>v{version}</code>
              <button
                className="ghost mini"
                type="button"
                disabled={version === number(policy?.version)}
                onClick={() => {
                  if (window.confirm(t('回滚到策略 v{{version}}？', { version })))
                    void updatePolicy(() => rollbackAttentionPolicy(actor, version))
                }}
              >
                <RotateCcw size={13} />
                {t('回滚')}
              </button>
            </div>
          ))}
        </div>
      </Panel>
      {auditRoom && (
        <AuditDrawer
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
function InviteCard({ invite }: { invite: ImInvite }) {
  const ticket = asRecord(invite.ticket)
  const note = text(invite.inviter_note)
  return (
    <article className="im-invite-card">
      <b>{text(ticket.room_name, text(ticket.room_id, '—'))}</b>
      <span>
        {text(ticket.room_kind)} · {t('邀请人')}{' '}
        {text(ticket.inviter_actor, text(ticket.inviter_node_id, '—'))}
      </span>
      {note && <p>{note}</p>}
      <small>
        {t('固定截止时间')} · {ticket.expires_at ? formatDateTime(String(ticket.expires_at)) : '—'}
      </small>
      <span className="im-readonly-label">{t('只读观测')}</span>
    </article>
  )
}
