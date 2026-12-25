import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Check, Lock, LockOpen, Plus, RefreshCw, RotateCcw, Trash2, X } from 'lucide-react'
import { formatDateTime } from '../../lib/dateTime'
import { t, useAdminI18n } from '../../i18n/admin'
import { Empty, Loading, useLoad, useUrlTab } from '../primitives'
import { CopyButton, DataTable, Drawer, useConfirm } from '@coworker/ui/patterns'
import {
  Tag,
  Button,
  Checkbox,
  Input,
  ProgressBar,
  SegmentedControl,
  Select,
  Tabs,
} from '@coworker/ui/primitives'
import { parsePairingPreview } from './pairingPreview'
import { sectionHref } from '../adminNavigation'
import { HubTabs, useHubNavigate, usePageChrome } from '../pageChrome'
import { IM_PLUGIN_ID, usePluginRuntime } from '../pluginRuntime'
import {
  addPeer,
  createPairInvite,
  deletePeer,
  dropExpiredChat,
  fetchActorAttention,
  fetchActorInvites,
  fetchImNetwork,
  fetchImNode,
  fetchPairInvites,
  fetchPairRequests,
  fetchPairingBundle,
  fetchPeers,
  fetchRelayHealth,
  fetchRoomAudit,
  fetchRooms,
  flushOutbox,
  patchImNetwork,
  patchImSettings,
  patchPeer,
  patchRoomQuota,
  purgeRoom,
  resendPeerPairing,
  respondPairRequest,
  retireRoom,
  revokePairInvite,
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
  type ImNode,
  type ImPairInviteCreated,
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
const MEGABYTE = 1024 * 1024
const QUOTA_CHIPS = [50, 100, 500] as const

/** The subset of `useLoad` a view receives from the page that owns the shared data. */
type LoadResult<T> = {
  data: T | null
  error: string
  loading: boolean
  reload: () => Promise<void>
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
const text = (value: unknown, fallback = '') => (typeof value === 'string' ? value : fallback)
const number = (value: unknown) => (Number.isFinite(Number(value)) ? Number(value) : 0)
const bytesLabel = (bytes: number) => `${(bytes / MEGABYTE).toFixed(2)} MB`
const megabytes = (bytes: number) => Math.round((bytes / MEGABYTE) * 10) / 10
const megabytesLabel = (bytes: number) => `${megabytes(bytes)} MB`
const quotaPercent = (used: number, quota: number) =>
  quota > 0 ? Math.min(100, Math.round((used / quota) * 1000) / 10) : 0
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
const roomName = (room: ImRoom) => text(room.name, text(room.room_name, room.room_id))
const roomMembers = (room: ImRoom) =>
  number(room.member_count ?? (Array.isArray(room.members) ? room.members.length : 0))
const roomSeq = (room: ImRoom) => number(room.latest_seq ?? room.seq ?? room.last_seq)
const roomUsedBytes = (room: ImRoom) => number(room.attachment_bytes ?? room.storage_bytes)
const roomQuotaBytes = (room: ImRoom) => {
  const quota = room.quota_bytes ?? room.storage_limit_bytes
  return quota == null ? null : number(quota)
}
const isLocalMember = (room: ImRoom) => room.is_local_member === true
const roomIsRetiring = (room: ImRoom) => Boolean(room.eviction_at) && room.archived !== true
const roomKindLabel = (room: ImRoom) => {
  const kind = text(room.kind, text(room.room_type))
  return kind === 'group' ? t('群聊') : kind === 'dm' ? t('私聊') : t('外部托管')
}

function ImPluginDisabledView({
  error,
  onRefresh,
  loading,
  publishChrome = true,
}: {
  error?: string
  onRefresh?: () => void
  loading?: boolean
  publishChrome?: boolean
}) {
  const { language } = useAdminI18n()
  const navigate = useHubNavigate()
  const actions = useMemo(
    () => (
      <>
        <span className="hub-pill" data-tone="neutral">
          <i />
          {t('已停用')}
        </span>
        {onRefresh && (
          <Button size="sm" onClick={onRefresh} disabled={loading} aria-label={t('刷新')}>
            <RefreshCw size={14} />
            {t('刷新')}
          </Button>
        )}
      </>
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t() reads active language
    [onRefresh, loading, language],
  )
  usePageChrome(
    publishChrome ? { description: t('本机节点治理、托管房间与点对点策略'), actions } : null,
    [publishChrome, actions, language],
  )
  return (
    <div className="attention-rooms-page page-stack">
      <section className="im-card">
        <div className="hub-section-title">
          <div>
            <h2>{t('IM 插件未启用或暂不可用')}</h2>
            <p className="muted">
              {error
                ? t(
                    '无法访问本机 IM 节点接口（{{error}}）。如果已停用 builtin:im 插件，可前往设置中的插件管理重新启用。',
                    { error },
                  )
                : t('builtin:im 插件当前未启用，可前往设置中的插件管理重新启用。')}
            </p>
          </div>
          <Button size="sm" variant="primary" onClick={() => navigate(sectionHref('plugins'))}>
            {t('前往插件管理')}
          </Button>
        </div>
      </section>
    </div>
  )
}

export function AttentionRoomsPage({ hostName }: { hostName: string }) {
  const { isPluginActive, managed, loaded } = usePluginRuntime()
  if (managed && !loaded) {
    return <Loading error="" />
  }
  if (!isPluginActive(IM_PLUGIN_ID)) {
    return <ImPluginDisabledView />
  }
  return <AttentionRoomsActivePage hostName={hostName} />
}

function AttentionRoomsActivePage({ hostName: _hostName }: { hostName: string }) {
  const { language } = useAdminI18n()
  const [view, setView] = useUrlTab<OpsView>('im_ops_view', OPS_VIEWS, 'network')
  // `useUrlTab` returns a fresh setter every render; keep the published tab row stable
  // so the shell chrome does not republish on every page render.
  const setViewRef = useRef(setView)
  setViewRef.current = setView
  const changeView = useCallback((next: OpsView) => setViewRef.current(next), [])
  // The page owns the data every view reads so it can publish one chrome with the
  // tab counts and a refresh that reloads whatever view is active.
  const node = useLoad(fetchImNode, [])
  const rooms = useLoad(fetchRooms, [])
  const [refreshKey, setRefreshKey] = useState(0)
  const roomCount = rooms.data?.length ?? 0
  const online = Boolean(node.data)
  const refresh = () => {
    setRefreshKey((current) => current + 1)
    void node.reload()
    void rooms.reload()
  }
  const tabs = useMemo(
    () => (
      <HubTabs
        label={t('IM 运维视图')}
        value={view}
        onChange={changeView}
        items={[
          // The first view used to be labelled “IM 网络与好友”; the Hub design names it 协作网络.
          { id: 'network' as const, label: t('协作网络') },
          {
            id: 'rooms' as const,
            label: t('托管房间与存储'),
            count: rooms.data ? `(${roomCount})` : undefined,
          },
          { id: 'relay' as const, label: t('中继健康与队列') },
          { id: 'attention' as const, label: t('注意力与房间策略') },
        ]}
      />
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t() reads module-level active language; language refreshes localized tab labels
    [view, rooms.data, roomCount, language, changeView],
  )
  const imUnavailable = !node.loading && !node.data && Boolean(node.error)
  const actions = useMemo(
    () => (
      <>
        <Tag shape="pill" tone={online ? 'success' : 'neutral'} dot>
          {t(imUnavailable ? '已停用' : '节点在线')}
        </Tag>
        <Button
          size="sm"
          onClick={refresh}
          disabled={node.loading || rooms.loading}
          aria-label={t('刷新')}
        >
          <RefreshCw size={14} />
          {t('刷新')}
        </Button>
      </>
    ),
    // `refresh` only closes over stable `useLoad` reload callbacks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [online, imUnavailable, node.loading, rooms.loading, language],
  )
  usePageChrome(
    {
      description: t('本机节点治理、托管房间与点对点策略'),
      ...(imUnavailable ? {} : { tabs }),
      actions,
    },
    [imUnavailable, tabs, actions, language],
  )
  if (imUnavailable) {
    return (
      <ImPluginDisabledView
        error={node.error}
        onRefresh={refresh}
        loading={node.loading || rooms.loading}
        publishChrome={false}
      />
    )
  }
  return (
    <div className="attention-rooms-page page-stack">
      {view === 'network' && (
        <NetworkPeersView
          node={node}
          refreshKey={refreshKey}
          onRoomsChanged={() => void rooms.reload()}
        />
      )}
      {view === 'rooms' && <HostedRoomsView node={node} rooms={rooms} refreshKey={refreshKey} />}
      {view === 'relay' && <RelayView refreshKey={refreshKey} />}
      {view === 'attention' && <AttentionPolicyView node={node} refreshKey={refreshKey} />}
    </div>
  )
}

function shortFingerprint(publicKey: string): string {
  return (publicKey.match(/.{1,4}/g) ?? []).slice(0, 5).join(' ')
}

function NetworkPeersView({
  node,
  refreshKey,
  onRoomsChanged,
}: {
  node: LoadResult<ImNode>
  refreshKey: number
  /** Called after an unbind so the hosted-rooms view reflects the removals. */
  onRoomsChanged: () => void
}) {
  const request = useConfirm()
  const peerList = useLoad(fetchPeers, [])
  const pairing = useLoad(fetchPairingBundle, [])
  const imNetwork = useLoad(fetchImNetwork, [])
  const pairInvites = useLoad(fetchPairInvites, [])
  const pairRequests = useLoad(fetchPairRequests, [])
  const [bundle, setBundle] = useState('')
  const [pairNote, setPairNote] = useState('')
  const [publicEndpointDraft, setPublicEndpointDraft] = useState('')
  const [networkTouched, setNetworkTouched] = useState(false)
  const [networkBusy, setNetworkBusy] = useState(false)
  const [networkError, setNetworkError] = useState('')
  const [networkNotice, setNetworkNotice] = useState('')
  const [inviteLabel, setInviteLabel] = useState('')
  const [inviteTtl, setInviteTtl] = useState<'15m' | '24h'>('15m')
  const [inviteMaxUses, setInviteMaxUses] = useState<'1' | '5' | '10'>('1')
  const [inviteAutoAccept, setInviteAutoAccept] = useState(true)
  const [inviteBusy, setInviteBusy] = useState(false)
  const [inviteError, setInviteError] = useState('')
  const [createdInvite, setCreatedInvite] = useState<ImPairInviteCreated | null>(null)
  const [busyRequests, setBusyRequests] = useState<ReadonlySet<string>>(() => new Set())
  const [reEnableChecks, setReEnableChecks] = useState<ReadonlySet<string>>(() => new Set())
  const [requestError, setRequestError] = useState('')
  const [copyNotice, setCopyNotice] = useState('')
  const [copyError, setCopyError] = useState('')
  const [settingsError, setSettingsError] = useState('')
  const [peerError, setPeerError] = useState('')
  const [peerNotice, setPeerNotice] = useState('')
  const [busyPeers, setBusyPeers] = useState<ReadonlySet<string>>(() => new Set())
  useEffect(() => {
    if (refreshKey > 0) {
      void peerList.reload()
      void pairing.reload()
      void imNetwork.reload()
      void pairInvites.reload()
      void pairRequests.reload()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey])
  const effectivePublicEndpointDraft = networkTouched
    ? publicEndpointDraft
    : (imNetwork.data?.public_endpoint ?? '')
  const applyNetworkEndpoint = async (value: string | null) => {
    setNetworkBusy(true)
    setNetworkError('')
    setNetworkNotice('')
    try {
      await patchImNetwork(value)
      setPublicEndpointDraft('')
      setNetworkTouched(false)
      await Promise.all([imNetwork.reload(), pairing.reload(), node.reload()])
      setNetworkNotice(
        value
          ? t('公网 IM 端点已更新，配对码已立即刷新')
          : t('已恢复自动端点解析，配对码已立即刷新'),
      )
    } catch (cause) {
      setNetworkError(cause instanceof Error ? cause.message : t('保存失败'))
    } finally {
      setNetworkBusy(false)
    }
  }
  const saveNetworkEndpoint = async (event: FormEvent) => {
    event.preventDefault()
    await applyNetworkEndpoint(effectivePublicEndpointDraft.trim() || null)
  }
  const copyText = async (value: string, success: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopyNotice(success)
      setCopyError('')
    } catch {
      setCopyNotice('')
      setCopyError(t('无法访问剪贴板，请手动复制。'))
    }
  }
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
  const handleCreateInvite = async () => {
    setInviteBusy(true)
    setInviteError('')
    try {
      const ttl_ms = inviteAutoAccept || inviteTtl === '15m' ? 15 * 60 * 1000 : 24 * 60 * 60 * 1000
      const max_uses = inviteAutoAccept ? 1 : Number(inviteMaxUses)
      const created = await createPairInvite({
        ...(inviteLabel.trim() ? { label: inviteLabel.trim() } : {}),
        ttl_ms,
        max_uses,
        mode: inviteAutoAccept ? 'auto_accept' : 'confirm',
      })
      setCreatedInvite(created)
      setInviteLabel('')
      await pairInvites.reload()
      await copyText(created.invite_code, t('好友邀请码已复制'))
    } catch (cause) {
      setInviteError(cause instanceof Error ? cause.message : t('生成邀请码失败'))
    } finally {
      setInviteBusy(false)
    }
  }
  const handleRevokeInvite = async (tokenId: string) => {
    setInviteError('')
    try {
      await revokePairInvite(tokenId)
      if (createdInvite?.invite.token_id === tokenId) setCreatedInvite(null)
      await pairInvites.reload()
    } catch (cause) {
      setInviteError(cause instanceof Error ? cause.message : t('撤销邀请码失败'))
    }
  }
  const handleRespondRequest = async (requestId: string, decision: 'accept' | 'decline') => {
    setBusyRequests((current) => new Set(current).add(requestId))
    setRequestError('')
    try {
      await respondPairRequest(requestId, {
        decision,
        ...(decision === 'accept' && reEnableChecks.has(requestId) ? { re_enable: true } : {}),
      })
      await Promise.all([pairRequests.reload(), pairInvites.reload(), peerList.reload()])
    } catch (cause) {
      setRequestError(cause instanceof Error ? cause.message : t('处理好友请求失败'))
    } finally {
      setBusyRequests((current) => {
        const next = new Set(current)
        next.delete(requestId)
        return next
      })
    }
  }
  const settings = node.data?.settings
  const update = async (patch: Record<string, unknown>) => {
    try {
      await patchImSettings(patch)
      await node.reload()
      setSettingsError('')
    } catch (cause) {
      setSettingsError(cause instanceof Error ? cause.message : t('保存失败'))
    }
  }
  const isInviteInput = bundle.trim().startsWith('im-pair:v1:')
  const nodeRoot = asRecord(node.data)
  const identity: Record<string, unknown> = node.data?.identity || {}
  const nodeId = text(identity.node_id, text(nodeRoot.node_id, '—'))
  const bundlePreview = useMemo(
    () => parsePairingPreview(bundle, { localNodeId: nodeId !== '—' ? nodeId : undefined }),
    [bundle, nodeId],
  )
  const submitPeer = async (event: FormEvent) => {
    event.preventDefault()
    try {
      const result = await addPeer(bundle.trim(), isInviteInput ? pairNote : undefined)
      setBundle('')
      setPairNote('')
      setPeerError('')
      setPeerNotice(
        result.pair_status === 'paired'
          ? t('已通过邀请码完成双向配对')
          : result.pair_status === 'pending'
            ? t('好友请求已发送，等待对方确认')
            : result.pair_status === 'unreachable'
              ? t('已暂存节点，但暂无法连通对方端点，请检查网络或中继后重发申请')
              : t('好友节点已添加'),
      )
      await peerList.reload()
    } catch (cause) {
      setPeerNotice('')
      setPeerError(cause instanceof Error ? cause.message : t('添加好友失败'))
    }
  }
  const activeInvites = (pairInvites.data || []).filter(
    (inv) => inv.status === 'active' || inv.status === 'claimed',
  )
  const pendingRequests = (pairRequests.data || []).filter((req) => req.status === 'pending')
  const publicKey = text(identity.public_key, text(nodeRoot.public_key, '—'))
  const capabilities = (['participant', 'relay', 'host'] as const).filter(
    (key) => settings?.capabilities?.[key],
  )
  const peers = peerList.data || []
  return (
    <>
      <section className="im-card im-node-card">
        {node.loading && !node.data ? (
          <Loading />
        ) : node.error && !node.data ? (
          <Loading error={node.error} />
        ) : (
          <>
            <div className="im-node-head">
              <span className="im-node-avatar" aria-hidden="true">
                im
              </span>
              <div className="im-node-identity">
                <div className="im-node-id">
                  <code>{nodeId}</code>
                  <Tag shape="pill" tone={'success'} dot>
                    {t('在线')}
                  </Tag>
                </div>
                <p>{t('公开身份与可配对能力摘要。')}</p>
              </div>
              <div className="im-node-caps">
                {capabilities.map((key) => (
                  <Tag tone={'accent'} key={key}>
                    {t(key === 'participant' ? 'Participant' : key === 'relay' ? 'Relay' : 'Host')}
                  </Tag>
                ))}
              </div>
            </div>
            <div className="im-node-meta">
              <div className="im-node-meta-cell">
                <span>{t('节点 ID')}</span>
                <code title={nodeId}>{nodeId}</code>
              </div>
              <div className="im-node-meta-cell">
                <span>{t('公钥')}</span>
                <code title={publicKey}>{publicKey}</code>
                <CopyButton
                  className="im-copy-button"
                  iconOnly
                  variant="ghost"
                  disabled={publicKey === '—'}
                  value={publicKey}
                  label={t('复制公钥')}
                  copiedLabel={t('公钥已复制')}
                  failedLabel={t('复制失败')}
                  onCopied={() => {
                    setCopyNotice(t('公钥已复制'))
                    setCopyError('')
                  }}
                  onError={() => {
                    setCopyNotice('')
                    setCopyError(t('无法访问剪贴板，请手动复制。'))
                  }}
                />
              </div>
            </div>
            <div className="im-pairing">
              <div className="im-pairing-copy">
                <b>{t('节点配对包')}</b>
                <small>{t('使用节点配对包建立直接好友关系。')}</small>
              </div>
              <div className="im-pairing-row">
                <input
                  className="im-mono-field"
                  readOnly
                  aria-label={t('Pairing Bundle')}
                  value={pairing.data?.pairing_code || ''}
                />
                <CopyButton
                  variant="primary"
                  size="sm"
                  disabled={!pairing.data?.pairing_code}
                  value={pairing.data?.pairing_code || ''}
                  label={t('复制配对包')}
                  copiedLabel={t('配对包已复制')}
                  failedLabel={t('复制失败')}
                  onCopied={() => {
                    setCopyNotice(t('配对包已复制'))
                    setCopyError('')
                  }}
                  onError={() => {
                    setCopyNotice('')
                    setCopyError(t('无法访问剪贴板，请手动复制。'))
                  }}
                />
              </div>
            </div>
            {(copyNotice || copyError) && (
              <p className={copyError ? 'im-feedback error' : 'im-feedback'}>
                {copyError || copyNotice}
              </p>
            )}
            {imNetwork.data &&
              (() => {
                const net = imNetwork.data
                const endpointSource =
                  net.endpoint_source ??
                  (net.public_endpoint ? 'manual' : net.tunnel_url ? 'tunnel' : 'none')
                const effectiveEndpoint =
                  net.effective_endpoint ??
                  net.public_endpoint ??
                  (net.tunnel_url ? `${net.tunnel_url.replace(/\/+$/u, '')}/a2a` : null)
                const isQuickTunnel =
                  endpointSource === 'tunnel' &&
                  (net.tunnel_mode === 'quick' ||
                    Boolean(effectiveEndpoint?.includes('.trycloudflare.com')))
                return (
                  <form className="im-network-section" onSubmit={saveNetworkEndpoint}>
                    <div className="im-pairing">
                      <div className="im-pairing-copy">
                        <div className="im-pairing-heading">
                          <b>{t('跨设备可达端点（可选）')}</b>
                          {endpointSource === 'tunnel' ? (
                            <Tag shape="pill" tone={'success'} dot>
                              {t('自动 · Cloudflare Tunnel')}
                            </Tag>
                          ) : endpointSource === 'manual' ? (
                            <Tag shape="pill" tone={'success'} dot>
                              {t('已配置公网 HTTPS')}
                            </Tag>
                          ) : net.relay_connected ? (
                            <Tag tone={'accent'}>{t('自托管中继在线')}</Tag>
                          ) : (
                            <Tag tone={'neutral'}>{t('仅本机回环')}</Tag>
                          )}
                        </div>
                        <small>
                          {endpointSource === 'tunnel'
                            ? isQuickTunnel
                              ? t(
                                  '已自动使用当前临时 Cloudflare Tunnel 端点（重启后地址会变化，长期配对建议固定隧道或域名）；留空保持自动。',
                                )
                              : t(
                                  '已自动使用当前 Cloudflare Tunnel 端点，配对码随隧道同步更新；留空保持自动，也可填写自定义地址覆盖。',
                                )
                            : endpointSource === 'manual'
                              ? t(
                                  '当前已通告自定义公网 HTTPS 端点，远程 DSH 可直接粘贴邀请码并通过反向流收信。',
                                )
                              : net.relay_connected
                                ? t('当前已启用自托管中继，也可按需配置直连 HTTPS 端点覆盖。')
                                : t(
                                    '当前仅通告本机回环地址；启用 Cloudflare Tunnel 将自动生效，也可手动填写可达 HTTPS 端点（保存立即生效，无需重启）。',
                                  )}
                        </small>
                      </div>
                      <div className="im-pairing-row">
                        <input
                          className="im-mono-field"
                          type="url"
                          value={effectivePublicEndpointDraft}
                          disabled={networkBusy}
                          aria-label={t('公网 HTTPS /a2a 端点')}
                          placeholder={
                            endpointSource === 'tunnel' && effectiveEndpoint
                              ? effectiveEndpoint
                              : 'https://im.example.com/a2a'
                          }
                          onChange={(event) => {
                            setPublicEndpointDraft(event.target.value)
                            setNetworkTouched(true)
                            setNetworkError('')
                            setNetworkNotice('')
                          }}
                        />
                        {endpointSource === 'manual' && (
                          <Button
                            size="sm"
                            type="button"
                            disabled={networkBusy}
                            onClick={() => void applyNetworkEndpoint(null)}
                          >
                            {t(net.tunnel_url ? '恢复自动' : '清除')}
                          </Button>
                        )}
                        <Button variant="primary" size="sm" type="submit" disabled={networkBusy}>
                          {t(networkBusy ? '保存中…' : '保存端点')}
                        </Button>
                      </div>
                    </div>
                    {Array.isArray(net.candidates) && net.candidates.length > 0 && (
                      <div className="im-network-candidates">
                        <small className="im-muted">{t('检测到可用端点候选：')}</small>
                        {net.candidates.map((candidate) => (
                          <button
                            key={candidate.url}
                            type="button"
                            className="im-chip"
                            disabled={networkBusy}
                            onClick={() => {
                              setPublicEndpointDraft(candidate.url)
                              setNetworkTouched(true)
                              setNetworkError('')
                              setNetworkNotice('')
                            }}
                          >
                            {candidate.label}
                          </button>
                        ))}
                      </div>
                    )}
                    {(networkError || networkNotice) && (
                      <p className={networkError ? 'im-feedback error' : 'im-feedback'}>
                        {networkError || networkNotice}
                      </p>
                    )}
                  </form>
                )
              })()}
            <div className="im-pair-invites">
              <div className="im-pairing-copy">
                <b>{t('一次性好友邀请码')}</b>
                <small>
                  {t(
                    '生成限时、限次的邀请码发给对方单向导入；请求仅在本管理端审批，不进入 Agent 上下文。',
                  )}
                </small>
              </div>
              <div className="im-pair-invite-form">
                <Input
                  className="im-invite-note"
                  value={inviteLabel}
                  maxLength={80}
                  disabled={inviteBusy}
                  placeholder={t('本地备注（选填，例如：给小王）')}
                  aria-label={t('本地备注（选填，例如：给小王）')}
                  onChange={(event) => setInviteLabel(event.target.value)}
                />
                {!inviteAutoAccept && (
                  <>
                    <SegmentedControl
                      className="im-invite-segmented"
                      label={t('邀请码有效期')}
                      value={inviteTtl}
                      disabled={inviteBusy}
                      onChange={(next) => setInviteTtl(next === '24h' ? '24h' : '15m')}
                      options={[
                        { value: '15m', label: t('15 分钟') },
                        { value: '24h', label: t('24 小时') },
                      ]}
                    />
                    <SegmentedControl
                      className="im-invite-segmented"
                      label={t('可用次数')}
                      value={inviteMaxUses}
                      disabled={inviteBusy}
                      onChange={(next) =>
                        setInviteMaxUses(next === '5' || next === '10' ? next : '1')
                      }
                      options={[
                        { value: '1', label: t('限用 1 次') },
                        { value: '5', label: t('限用 5 次') },
                        { value: '10', label: t('限用 10 次') },
                      ]}
                    />
                  </>
                )}
                <Button
                  variant="primary"
                  size="sm"
                  disabled={inviteBusy}
                  onClick={() => void handleCreateInvite()}
                >
                  {t(inviteBusy ? '生成中…' : '生成好友邀请码')}
                </Button>
              </div>
              <div className="im-pair-invite-mode">
                <SegmentedControl
                  className="im-invite-mode"
                  label={t('邀请通过方式')}
                  value={inviteAutoAccept ? 'auto' : 'confirm'}
                  disabled={inviteBusy}
                  onChange={(next) => {
                    const auto = next === 'auto'
                    setInviteAutoAccept(auto)
                    if (auto) {
                      setInviteTtl('15m')
                      setInviteMaxUses('1')
                    }
                  }}
                  options={[
                    { value: 'auto', label: t('免确认') },
                    { value: 'confirm', label: t('需人工确认') },
                  ]}
                />
                {inviteAutoAccept && (
                  <small className="im-muted">
                    {t('免确认邀请 15 分钟有效、限用 1 次，适合自绑多端。')}
                  </small>
                )}
              </div>
              {inviteError && <p className="im-feedback error">{inviteError}</p>}
              {createdInvite && (
                <div className="im-pair-invite-created">
                  <small>{t('一次性邀请码仅展示一次，请复制发给对方：')}</small>
                  <div className="im-pairing-row">
                    <input
                      className="im-mono-field"
                      readOnly
                      aria-label={t('一次性好友邀请码')}
                      value={createdInvite.invite_code}
                    />
                    <CopyButton
                      size="sm"
                      value={createdInvite.invite_code}
                      label={t('复制邀请码')}
                      copiedLabel={t('好友邀请码已复制')}
                      failedLabel={t('复制失败')}
                      onCopied={() => {
                        setCopyNotice(t('好友邀请码已复制'))
                        setCopyError('')
                      }}
                      onError={() => {
                        setCopyNotice('')
                        setCopyError(t('无法访问剪贴板，请手动复制。'))
                      }}
                    />
                  </div>
                </div>
              )}
              {activeInvites.length > 0 && (
                <ul className="im-pair-invite-list">
                  {activeInvites.map((inv) => (
                    <li className="im-pair-invite-item" key={inv.token_id}>
                      <div className="im-pair-request-meta">
                        <b>{inv.label || inv.token_id}</b>
                        <Tag tone={'accent'}>
                          {t(inv.mode === 'auto_accept' ? '免确认' : '需人工确认')}
                        </Tag>
                        <span>
                          {inv.used_count + inv.pending_count}/{inv.max_uses}
                        </span>
                        <span>{formatDateTime(inv.expires_at)}</span>
                      </div>
                      <Button size="sm" onClick={() => void handleRevokeInvite(inv.token_id)}>
                        {t('撤销')}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
      </section>
      {pendingRequests.length > 0 && (
        <section className="im-card im-pair-requests">
          <div className="hub-section-title">
            <div>
              <h2>
                {t('待确认好友请求')}
                <span className="im-title-count">({pendingRequests.length})</span>
              </h2>
              <p>{t('核对节点 ID、Ed25519 指纹与端点后再同意；拒绝将静默处理。')}</p>
            </div>
          </div>
          {requestError && <p className="im-feedback error">{requestError}</p>}
          <ul className="im-pair-request-list">
            {pendingRequests.map((req) => {
              const busy = busyRequests.has(req.request_id)
              const reEnableChecked = reEnableChecks.has(req.request_id)
              return (
                <li className="im-pair-request-card" key={req.request_id}>
                  <div className="im-pair-request-body">
                    <div className="im-friend-id">
                      <b>{req.requester_name}</b>
                      <Tag tone={'neutral'}>{t('对方自报')}</Tag>
                      <code>{req.requester_node_id}</code>
                    </div>
                    <div className="im-pair-request-meta">
                      <span>ed25519 {shortFingerprint(req.requester_public_key)}</span>
                      <span>
                        {req.requester_endpoint ||
                          (req.requester_reachability === 'outbound_only'
                            ? t('仅出站节点（经反向流收信）')
                            : t('未提供直连端点'))}
                      </span>
                      {req.invite_label ? <span>{req.invite_label}</span> : null}
                      <span>{formatDateTime(req.expires_at)}</span>
                    </div>
                    {req.note ? <small className="im-wrap">{req.note}</small> : null}
                    {req.loopback_warning ? (
                      <p className="im-pair-warning">
                        {t(
                          '远端连接声明了本机回环端点，同意后默认仅信任其入站连接，不保存回环出站地址。',
                        )}
                      </p>
                    ) : null}
                    {req.existing_disabled ? (
                      <label className="im-pair-invite-check">
                        <Checkbox
                          checked={reEnableChecked}
                          disabled={busy}
                          onChange={(event) => {
                            const checked = event.target.checked
                            setReEnableChecks((current) => {
                              const next = new Set(current)
                              if (checked) next.add(req.request_id)
                              else next.delete(req.request_id)
                              return next
                            })
                          }}
                        />
                        <span>{t('该节点已停用，勾选此项以在同意时重新启用')}</span>
                      </label>
                    ) : null}
                  </div>
                  <div className="im-pair-request-actions">
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => void handleRespondRequest(req.request_id, 'decline')}
                    >
                      <X size={14} />
                      {t('拒绝')}
                    </Button>
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={busy || (Boolean(req.existing_disabled) && !reEnableChecked)}
                      onClick={() => void handleRespondRequest(req.request_id, 'accept')}
                    >
                      <Check size={14} />
                      {t('同意并添加')}
                    </Button>
                  </div>
                </li>
              )
            })}
          </ul>
        </section>
      )}
      <section className="im-card">
        <div className="hub-section-title">
          <div>
            <h2>{t('全局节点策略')}</h2>
            <p>{t('这些设置适用于整个 CoWorker 节点。')}</p>
          </div>
        </div>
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
            <Button
              size="sm"
              disabled={!settings}
              onClick={() => void update({ relay_locked: !settings?.relay_locked })}
            >
              {settings?.relay_locked ? <LockOpen size={14} /> : <Lock size={14} />}
              {t(settings?.relay_locked ? '解除锁定' : '锁定中继')}
            </Button>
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
            <Tag shape="pill" tone={settings?.capabilities.participant ? 'success' : 'neutral'} dot>
              {t(settings?.capabilities.participant ? '启用' : '停用')}
            </Tag>
          </div>
        </div>
        {settingsError && <p className="im-feedback error">{settingsError}</p>}
      </section>
      <section className="im-card">
        <div className="hub-section-title">
          <div>
            <h2>
              {t('直接好友')}
              {peerList.data ? <span className="im-title-count">({peers.length})</span> : null}
            </h2>
            <p>{t('添加使用 Pairing Bundle；每个好友仅提供中继转发开关。')}</p>
          </div>
          <Button size="sm" onClick={() => void peerList.reload()} disabled={peerList.loading}>
            <Plus size={14} />
            {t('添加好友节点')}
          </Button>
        </div>
        <form className="im-peer-add" onSubmit={submitPeer}>
          <label>
            <span>{t('粘贴 Pairing Bundle 或好友邀请码')}</span>
            <input
              value={bundle}
              onChange={(event) => setBundle(event.target.value)}
              placeholder={t('粘贴配对包 im-id:v1:... 或好友邀请码 im-pair:v1:...')}
              aria-label={t('粘贴 Pairing Bundle 或好友邀请码')}
            />
          </label>
          {isInviteInput && (
            <label>
              <span>{t('打招呼附言（选填）')}</span>
              <input
                value={pairNote}
                maxLength={160}
                onChange={(event) => setPairNote(event.target.value)}
                placeholder={t('仅展示给对方审批人')}
                aria-label={t('打招呼附言（选填）')}
              />
            </label>
          )}
          <Button variant="primary" size="sm" type="submit" disabled={!bundle.trim()}>
            {t(isInviteInput ? '发送好友请求' : '添加好友')}
          </Button>
        </form>
        {bundlePreview && (
          <div
            className="im-pair-preview"
            data-pairing-preview={bundlePreview.valid ? bundlePreview.scope : 'invalid'}
          >
            {bundlePreview.valid ? (
              <>
                <div className="im-pair-request-meta">
                  <b>{bundlePreview.name}</b>
                  <code>{bundlePreview.nodeId}</code>
                  <Tag tone={'accent'}>
                    {t(bundlePreview.kind === 'invite' ? '一次性邀请码' : '静态配对包')}
                  </Tag>
                  <Tag tone={bundlePreview.scope === 'direct_https' ? 'accent' : 'neutral'}>
                    {t(
                      bundlePreview.scope === 'direct_https'
                        ? '公网 HTTPS'
                        : bundlePreview.scope === 'loopback_only'
                          ? '仅本机回环'
                          : bundlePreview.scope === 'outbound_only'
                            ? '仅出站节点'
                            : '无直连端点',
                    )}
                  </Tag>
                  <span>ed25519 {bundlePreview.fingerprint}</span>
                </div>
                {bundlePreview.warnings.includes('loopback_only') && (
                  <p className="im-pair-warning">
                    {t(
                      '此配对码仅包含本机回环地址（127.0.0.1），仅适用于同一台电脑；跨电脑连接请改用对方公网端点或中继。',
                    )}
                  </p>
                )}
                {bundlePreview.warnings.includes('expired') && (
                  <p className="im-pair-warning">{t('此邀请码已过期，请联系对方重新生成。')}</p>
                )}
                {bundlePreview.warnings.includes('self_node') && (
                  <p className="im-pair-warning">{t('这是本节点的配对码，不能导入自己。')}</p>
                )}
              </>
            ) : (
              <p className="im-feedback error">
                {t('配对码格式不完整或无法识别，请确认完整粘贴。')}
              </p>
            )}
          </div>
        )}
        {(peerError || peerNotice) && (
          <p className={peerError ? 'im-feedback error' : 'im-feedback'}>
            {peerError || peerNotice}
          </p>
        )}
        {peerList.loading && !peerList.data ? (
          <Loading />
        ) : peerList.error && !peerList.data ? (
          <Loading error={peerList.error} />
        ) : peers.length ? (
          <DataTable
            label={t('直接好友')}
            className="im-table im-friends-table"
            scrollClassName="im-table-scroll"
            rows={peers}
            rowKey={(peer) => peer.node_id}
            empty={null}
            columns={[
              {
                id: 'node',
                header: t('节点'),
                cell: (peer) => (
                  <>
                    <span className="im-friend-id">
                      <b>{text(peer.display_name, text(peer.name, peer.node_id.slice(0, 12)))}</b>
                      <code title={peer.node_id}>{peer.node_id}</code>
                    </span>
                    {Array.isArray(peer.endpoints) && peer.endpoints.length > 0 ? (
                      <small className="im-wrap">{peer.endpoints.join(', ')}</small>
                    ) : peer.endpoint ? (
                      <small className="im-wrap">{peer.endpoint}</small>
                    ) : null}
                  </>
                ),
              },
              {
                id: 'reachable',
                header: t('连通性'),
                cell: (peer) => {
                  if (!peer.enabled) {
                    return (
                      <Tag shape="pill" tone={'neutral'} dot>
                        {t('已停用')}
                      </Tag>
                    )
                  }
                  if (peer.pairing_state === 'pending_outbound') {
                    return (
                      <Tag shape="pill" tone={'accent'} dot>
                        {t('等待对方确认')}
                      </Tag>
                    )
                  }
                  if (!peer.online) {
                    return (
                      <Tag shape="pill" tone={'neutral'} dot>
                        {peer.reachability === 'outbound_only' ? t('反向流离线') : t('不可达')}
                      </Tag>
                    )
                  }
                  if (peer.reverse_connected) {
                    return (
                      <Tag shape="pill" tone={'success'} dot>
                        {t('反向长连在线')}
                      </Tag>
                    )
                  }
                  return peer.via_node_id || peer.relay_url ? (
                    <Tag shape="pill" tone={'accent'} dot>
                      {t('中继可达')}
                    </Tag>
                  ) : (
                    <Tag shape="pill" tone={'success'} dot>
                      {t('直连可达')}
                    </Tag>
                  )
                },
              },
              {
                id: 'capabilities',
                header: t('能力'),
                cell: (peer) => {
                  const peerCapabilities = asRecord(peer.capabilities)
                  const caps = (['participant', 'relay', 'host'] as const).filter(
                    (key) => peerCapabilities[key] === true,
                  )
                  return caps.length ? (
                    <span className="im-tag-row">
                      {caps.map((key) => (
                        <Tag key={key}>
                          {t(
                            key === 'participant'
                              ? 'Participant'
                              : key === 'relay'
                                ? 'Relay'
                                : 'Host',
                          )}
                        </Tag>
                      ))}
                    </span>
                  ) : (
                    <span className="im-muted">—</span>
                  )
                },
              },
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
                cellProps: () => ({ className: 'im-row-actions' }),
                cell: (peer) => (
                  <>
                    {peer.pairing_state === 'pending_outbound' && (
                      <Button
                        size="sm"
                        disabled={busyPeers.has(peer.node_id)}
                        onClick={() =>
                          void operatePeer(peer.node_id, () => resendPeerPairing(peer.node_id))
                        }
                      >
                        {t('重发申请')}
                      </Button>
                    )}{' '}
                    <button
                      className="danger-outline mini"
                      type="button"
                      disabled={busyPeers.has(peer.node_id)}
                      onClick={() => {
                        void request({
                          title: t(
                            '移除这个好友节点？该节点会被移出你托管的房间，你替它托管的房间会被终止并删除，本机也会退出由它托管的房间。',
                          ),
                          tone: 'danger',
                          confirmLabel: t('移除'),
                          onConfirm: async () => {
                            await operatePeer(peer.node_id, async () => {
                              await deletePeer(peer.node_id)
                              // Unbinding removes rooms on both sides; refresh the
                              // hosted-rooms view immediately afterwards.
                              onRoomsChanged()
                            })
                          },
                        })
                      }}
                    >
                      <Trash2 size={13} />
                      {t('移除')}
                    </button>
                  </>
                ),
              },
            ]}
          />
        ) : (
          <Empty text={t('还没有直接好友节点。')} />
        )}
      </section>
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
        className="im-switch"
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  )
}

function HostedRoomsView({
  node,
  rooms,
  refreshKey: _refreshKey,
}: {
  node: LoadResult<ImNode>
  rooms: LoadResult<ImRoom[]>
  refreshKey: number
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
  const rows = rooms.data || []
  const selected = rows.find((room) => room.room_id === selectedId) || null
  useEffect(() => {
    if (selectedId && rooms.data && !rooms.data.some((room) => room.room_id === selectedId))
      setSelectedId(null)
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
  if (rooms.loading && !rooms.data)
    return (
      <section className="im-card">
        <Loading />
      </section>
    )
  if (rooms.error && !rooms.data)
    return (
      <section className="im-card">
        <Loading error={rooms.error} />
      </section>
    )
  const retiring = rows.filter(roomIsRetiring).length
  const memberRooms = rows.filter(isLocalMember).length
  const usedBytes = rows.reduce((total, room) => total + roomUsedBytes(room), 0)
  const quotaBytes = rows.reduce((total, room) => total + (roomQuotaBytes(room) || 0), 0)
  return (
    <>
      <div className="im-rooms-layout" data-drawer={selected ? 'open' : undefined}>
        <div className="im-rooms-main page-stack">
          <section className="im-card im-rooms-summary" aria-label={t('托管房间与存储')}>
            <div className="im-summary-cell">
              <span>{t('托管房间')}</span>
              <strong>{t('{{count}} 个', { count: rows.length })}</strong>
              <small>
                {rows.length - retiring} {t('正常')} · {retiring} {t('卸任中')}
              </small>
            </div>
            <div className="im-summary-cell">
              <span>{t('附件总占用')}</span>
              <strong>
                {megabytesLabel(usedBytes)}
                {quotaBytes > 0 ? ` / ${megabytesLabel(quotaBytes)}` : ''}
              </strong>
              <small>
                {t('总配额利用率')} {quotaPercent(usedBytes, quotaBytes)}%
              </small>
            </div>
            <div className="im-summary-cell">
              <span>{t('可审计房间')}</span>
              <strong>
                {memberRooms} / {rows.length}
              </strong>
              <small>{t('非成员房间受 E2EE 保护')}</small>
            </div>
          </section>
          <section className="im-card" aria-label={t('托管房间与存储')}>
            {!selected && (notice || error) && (
              <p className={error ? 'im-feedback error' : 'im-feedback'}>{error || notice}</p>
            )}
            {rows.length ? (
              <div className="im-room-table">
                <DataTable
                  label={t('托管房间与存储')}
                  className="im-table"
                  scrollClassName="im-table-scroll"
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
                          className="im-room-open"
                          aria-pressed={selected?.room_id === room.room_id}
                          aria-label={`${roomName(room)} · ${t('托管房间详情')}`}
                          onClick={() => openRoom(room)}
                        >
                          <b>{roomName(room)}</b>
                          <code>{room.room_id}</code>
                        </button>
                      ),
                    },
                    {
                      id: 'kind',
                      header: t('形态'),
                      cell: (room) => <Tag>{roomKindLabel(room)}</Tag>,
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
                            <span className="im-storage-value">
                              {megabytes(used)}
                              {quota ? ` / ${megabytes(quota)}` : ''} MB
                            </span>
                            {quota && quota > 0 ? (
                              <ProgressBar
                                className="im-track"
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
                          <Tag shape="pill" tone={'neutral'} dot>
                            {t('非成员')} · E2EE
                          </Tag>
                        ) : roomIsRetiring(room) ? (
                          <Tag shape="pill" tone={'warning'} dot>
                            {t('7 天卸任中')}
                          </Tag>
                        ) : room.archived === true ? (
                          <Tag shape="pill" tone={'neutral'} dot>
                            {t('已归档')}
                          </Tag>
                        ) : (
                          <Tag shape="pill" tone={'success'} dot>
                            {t('正常运行')}
                          </Tag>
                        ),
                    },
                  ]}
                />
              </div>
            ) : (
              <Empty text={t('当前没有本机托管的房间。')} />
            )}
          </section>
        </div>
        {selected && (
          <RoomInspector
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
              void operate(() => patchRoomQuota(selected.room_id, bytes), t('配额已更新'))
            }
            onRetire={() => {
              void request({
                title: t('发起 7 天卸任托管通知？'),
                tone: 'danger',
                confirmLabel: t('发起通知'),
                onConfirm: async () => {
                  await operate(() => retireRoom(selected.room_id), t('已发起 7 天卸任通知'))
                },
              })
            }}
            onPurge={() => {
              void request({
                title: t('清理该房间已过期或已卸任的数据？'),
                tone: 'danger',
                confirmLabel: t('清理'),
                onConfirm: async () => {
                  await operate(() => purgeRoom(selected.room_id), t('过期附件块已清理'))
                },
              })
            }}
            onClose={() => setSelectedId(null)}
            notice={notice}
            error={error}
          />
        )}
      </div>
    </>
  )
}

function RoomInspector({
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
  room: ImRoom
  tab: 'quota' | 'audit'
  onTab: (next: 'quota' | 'audit') => void
  actor: string
  actors: readonly string[]
  onActor: (actor: string) => void
  quotaDraft: string | undefined
  onQuotaDraft: (value: string) => void
  onSaveQuota: (bytes: number) => void
  onRetire: () => void
  onPurge: () => void
  onClose: () => void
  notice: string
  error: string
}) {
  const used = roomUsedBytes(room)
  const quota = roomQuotaBytes(room) || 0
  const percent = quotaPercent(used, quota)
  const draft = quotaDraft ?? String(megabytes(quota))
  // The rooms endpoint reports the retirement deadline as an epoch number.
  const evictionAt = room.eviction_at
  const isMember = room.is_local_member === true
  const saveQuota = () => {
    const megabytesValue = Number(draft)
    if (!Number.isFinite(megabytesValue) || megabytesValue < 0) return
    onSaveQuota(Math.round(megabytesValue * MEGABYTE))
  }
  return (
    <aside className="im-drawer" aria-label={t('托管房间详情')}>
      <header className="im-drawer-head">
        <div>
          <h2>{roomName(room)}</h2>
          <code>{room.room_id}</code>
        </div>
        <button type="button" className="im-icon-button" aria-label={t('关闭')} onClick={onClose}>
          <X size={16} />
        </button>
      </header>
      <Tabs
        variant="underline"
        className="im-drawer-tabs"
        label={t('托管房间详情')}
        value={tab}
        onChange={onTab}
        options={[
          { value: 'quota', label: t('配额与治理') },
          { value: 'audit', label: t('只读审计') },
        ]}
      />
      {tab === 'audit' ? (
        <AuditBody room={room} actor={actor} actors={actors} onActor={onActor} />
      ) : (
        <div className="im-drawer-body">
          {(notice || error) && (
            <p className={error ? 'im-feedback error' : 'im-feedback'}>{error || notice}</p>
          )}
          <section className="im-drawer-block">
            <h3>{t('附件配额设置')}</h3>
            <p className="im-quota-line">
              {megabytesLabel(used)} / {quota > 0 ? megabytesLabel(quota) : '—'} ({percent}%)
            </p>
            <ProgressBar
              className="im-track im-track-wide"
              size="sm"
              value={percent}
              max={100}
              tone={percent >= 90 ? 'danger' : percent >= 75 ? 'warning' : 'accent'}
              label={t('存储占用 / 配额')}
              valueText={`${percent}%`}
            />
            <div className="im-quota-form">
              <label className="im-quota-input">
                <Input
                  type="number"
                  min="0"
                  step="1"
                  aria-label={t('配额 (MB)')}
                  value={draft}
                  onChange={(event) => onQuotaDraft(event.target.value)}
                />
                <span>MB</span>
              </label>
              <Button variant="primary" size="sm" onClick={saveQuota}>
                <Check size={14} />
                {t('保存配额')}
              </Button>
            </div>
            <div className="im-chips">
              {QUOTA_CHIPS.map((value) => (
                <button
                  key={value}
                  type="button"
                  className={draft === String(value) ? 'im-chip active' : 'im-chip'}
                  onClick={() => onQuotaDraft(String(value))}
                >
                  {value} MB
                </button>
              ))}
            </div>
          </section>
          <section className="im-drawer-block im-drawer-inset">
            <h3>{t('托管与成员信息')}</h3>
            <dl className="im-kv">
              <div>
                <dt>{t('房间所有者')}</dt>
                <dd>{text(room.owner_member_id, '—')}</dd>
              </div>
              <div>
                <dt>Host</dt>
                <dd>
                  <code>{text(room.host_node_id, '—')}</code>
                </dd>
              </div>
              <div>
                <dt>{t('本机成员身份')}</dt>
                <dd>
                  {isMember ? (
                    <span className="im-member-ok">
                      {t('是')} · {t('支持只读审计')}
                    </span>
                  ) : (
                    <Tag shape="pill" tone={'neutral'} dot>
                      {t('非成员')} · E2EE
                    </Tag>
                  )}
                </dd>
              </div>
              {typeof evictionAt === 'string' || typeof evictionAt === 'number' ? (
                <div>
                  <dt>{t('卸任截止')}</dt>
                  <dd>{formatDateTime(evictionAt)}</dd>
                </div>
              ) : null}
            </dl>
          </section>
          <section className="im-drawer-block">
            <h3>{t('治理操作')}</h3>
            <div className="im-governance-row">
              <div>
                <b>{t('发起 7 天卸任托管')}</b>
                <small>{t('通知成员迁移房间；7 天后自动解除托管。')}</small>
              </div>
              <Button size="sm" onClick={onRetire}>
                <RotateCcw size={13} />
                {t('卸任托管')}
              </Button>
            </div>
            <div className="im-governance-row">
              <div>
                <b>{t('清理过期附件块')}</b>
                <small>{t('回收已经过期或已经卸任的本地附件块。')}</small>
              </div>
              <button className="danger-outline mini" type="button" onClick={onPurge}>
                <Trash2 size={13} />
                {t('清理过期块')}
              </button>
            </div>
          </section>
        </div>
      )}
    </aside>
  )
}

function AuditBody({
  room,
  actor,
  actors,
  onActor,
  className = '',
}: {
  room: ImRoom
  actor: string
  actors: readonly string[]
  onActor: (actor: string) => void
  className?: string
}) {
  const audit = useLoad(() => fetchRoomAudit(room.room_id, actor), [room.room_id, actor])
  const roomView = audit.data || {}
  const messages = Array.isArray(roomView.messages) ? roomView.messages.map(asRecord) : []
  const actorList = [...new Set([actor, ...actors])]
  return (
    <div
      className={className ? `im-audit-panel ${className}` : 'im-audit-panel'}
      role="region"
      aria-label={t('只读 Transcript Audit')}
    >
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
    </div>
  )
}

function AuditModal({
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
  return (
    <Drawer
      size="lg"
      className="im-audit-drawer"
      closeLabel={t('关闭')}
      eyebrow={t('只读 Transcript Audit')}
      title={roomName(room)}
      description={t('严格只读审计；Admin 不提供发言或消息修改操作。')}
      onDismiss={onClose}
    >
      <AuditBody
        room={room}
        actor={actor}
        actors={actors}
        onActor={onActor}
        className="im-audit-in-modal"
      />
    </Drawer>
  )
}

function RelayView({ refreshKey }: { refreshKey: number }) {
  const relay = useLoad(fetchRelayHealth, [])
  const request = useConfirm()
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    if (refreshKey > 0) void relay.reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey])
  if (relay.loading && !relay.data)
    return (
      <section className="im-card">
        <Loading />
      </section>
    )
  if (relay.error && !relay.data)
    return (
      <section className="im-card">
        <Loading error={relay.error} />
      </section>
    )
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
    <section className="im-card">
      <div className="hub-section-title">
        <div>
          <h2>{t('中继健康与队列')}</h2>
          <p>
            {t(
              '按协议优先级观察待发送队列；control TTL 24 小时，chat TTL 10 分钟，blob 由 ACK 驱动并支持续传。',
            )}
          </p>
        </div>
      </div>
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
        <Button
          variant="primary"
          size="sm"
          onClick={() => void run(flushOutbox, t('Outbox 已冲刷'))}
        >
          <RefreshCw size={14} />
          {t('冲刷 Outbox')}
        </Button>
        <button
          className="danger-outline mini"
          type="button"
          onClick={() => {
            void request({
              title: t('丢弃所有过期的 chat 队列项？'),
              tone: 'danger',
              confirmLabel: t('丢弃过期 chat'),
              onConfirm: async () => {
                await run(dropExpiredChat, t('过期 chat 队列已丢弃'))
              },
            })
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
    </section>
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

function AttentionPolicyView({
  node,
  refreshKey,
}: {
  node: LoadResult<ImNode>
  refreshKey: number
}) {
  const actors = useMemo(() => {
    const identityActors = Array.isArray(node.data?.identity.actors)
      ? (node.data.identity.actors as string[])
      : ['main']
    return [...new Set(['main', ...identityActors])]
  }, [node.data])
  const request = useConfirm()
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
  useEffect(() => {
    if (refreshKey > 0) void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
  if (node.loading && !node.data)
    return (
      <section className="im-card">
        <Loading />
      </section>
    )
  if (data.loading && !data.data)
    return (
      <section className="im-card">
        <Loading />
      </section>
    )
  if (data.error && !data.data)
    return (
      <section className="im-card">
        <Loading error={data.error} />
      </section>
    )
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
      <section className="im-card">
        <div className="hub-section-title">
          <div>
            <h2>{t('注意力与房间策略')}</h2>
            <p>{t('主体策略、房间路由模式、L0 锁和待处理邀请的只读观测。')}</p>
          </div>
        </div>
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
          <label className="im-focus-field">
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
            onClick={() =>
              void updatePolicy(() => saveAttentionFocus(actor, [...focus, focusDraft]))
            }
            disabled={!focusDraft.trim()}
          >
            {t('保存焦点')}
          </Button>
        </div>
        <p className="im-focus-note">{t('焦点只更新注意力策略，不修改房间内容。')}</p>
        {focus.length > 0 && (
          <div className="im-badges">
            {focus.map((item) => (
              <span key={item}>{item}</span>
            ))}
          </div>
        )}
        {error && <p className="im-feedback error">{error}</p>}
      </section>
      <section className="im-card">
        <div className="hub-section-title">
          <div>
            <h2>{t('参与的房间与注意力路由')}</h2>
          </div>
        </div>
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
                    attentionModeLabel(mode)
                  ) : (
                    <Select
                      value={mode}
                      onChange={(value) =>
                        void updatePolicy(() =>
                          setAttentionMode(actor, key, value as AttentionMode),
                        )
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
                          void updatePolicy(() =>
                            setAttentionLock(actor, key, locked ? null : mode),
                          )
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
      </section>
      <section className="im-card">
        <div className="hub-section-title">
          <div>
            <h2>{t('待处理的 7 天邀请')}</h2>
          </div>
        </div>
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
      </section>
      {versions.length > 0 && (
        <section className="im-card">
          <div className="hub-section-title">
            <div>
              <h2>{t('策略历史与回滚')}</h2>
            </div>
          </div>
          <div className="im-history-list">
            {versions.map((version) => (
              <div key={version}>
                <code>v{version}</code>
                <button
                  className="ghost mini"
                  type="button"
                  disabled={version === number(policy?.version)}
                  onClick={() => {
                    void request({
                      title: t('回滚到策略 v{{version}}？', { version }),
                      tone: 'primary',
                      confirmLabel: t('回滚'),
                      onConfirm: async () => {
                        await updatePolicy(() => rollbackAttentionPolicy(actor, version))
                      },
                    })
                  }}
                >
                  <RotateCcw size={13} />
                  {t('回滚')}
                </button>
              </div>
            ))}
          </div>
        </section>
      )}
      {auditRoom && (
        <AuditModal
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
