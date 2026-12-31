import { LocalReachabilityBadge, parsePairingPreview } from '@coworker/ui/node-admin'
import { CopyButton, DataTable, useConfirm } from '@coworker/ui/patterns'
import { Button, Checkbox, Input, SegmentedControl, Tag } from '@coworker/ui/primitives'
import type { WebFormatService } from '@coworker/web-contracts'
import { Check, Lock, LockOpen, Plus, Trash2, X } from 'lucide-react'
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import type { ImApiClient } from './api.js'
import styles from './im.module.css'
import type { ImNode, ImPairInviteCreated } from './model.js'
import {
  EmptyBox,
  LoadState,
  SwitchCard,
  asRecord,
  shortFingerprint,
  text,
  useAsyncLoad,
  type AsyncLoadResult,
  type TranslateFn,
} from './shared.js'

export default function NetworkPeersView({
  imApi,
  format,
  t,
  node,
  refreshKey,
  onRoomsChanged,
}: {
  readonly imApi: ImApiClient
  readonly format: WebFormatService
  readonly t: TranslateFn
  readonly node: AsyncLoadResult<ImNode>
  readonly refreshKey: number
  readonly onRoomsChanged: () => void
}) {
  const request = useConfirm()
  const peerList = useAsyncLoad((signal) => imApi.fetchPeers(signal), [imApi])
  const pairing = useAsyncLoad((signal) => imApi.fetchPairingBundle(signal), [imApi])
  const imNetwork = useAsyncLoad((signal) => imApi.fetchImNetwork(signal), [imApi])
  const pairInvites = useAsyncLoad((signal) => imApi.fetchPairInvites(signal), [imApi])
  const pairRequests = useAsyncLoad((signal) => imApi.fetchPairRequests(signal), [imApi])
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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refreshKey triggers explicit reload
  }, [refreshKey])

  const effectivePublicEndpointDraft = networkTouched
    ? publicEndpointDraft
    : (imNetwork.data?.public_endpoint ?? '')

  const applyNetworkEndpoint = async (value: string | null) => {
    setNetworkBusy(true)
    setNetworkError('')
    setNetworkNotice('')
    try {
      await imApi.patchImNetwork(value)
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
      const created = await imApi.createPairInvite({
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
      await imApi.revokePairInvite(tokenId)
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
      await imApi.respondPairRequest(requestId, {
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
      await imApi.patchImSettings(patch)
      await node.reload()
      setSettingsError('')
    } catch (cause) {
      setSettingsError(cause instanceof Error ? cause.message : t('保存失败'))
    }
  }

  const isInviteInput = bundle.trim().startsWith('im-pair:v1:')
  const nodeRoot = asRecord(node.data)
  const identity: Record<string, unknown> = node.data?.identity ?? {}
  const nodeId = text(identity.node_id, text(nodeRoot.node_id, '—'))
  const bundlePreview = useMemo(
    () => parsePairingPreview(bundle, { localNodeId: nodeId !== '—' ? nodeId : undefined }),
    [bundle, nodeId],
  )

  const submitPeer = async (event: FormEvent) => {
    event.preventDefault()
    try {
      const result = await imApi.addPeer(bundle.trim(), isInviteInput ? pairNote : undefined)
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

  const activeInvites = (pairInvites.data ?? []).filter(
    (inv) => inv.status === 'active' || inv.status === 'claimed',
  )
  const pendingRequests = (pairRequests.data ?? []).filter((req) => req.status === 'pending')
  const publicKey = text(identity.public_key, text(nodeRoot.public_key, '—'))
  const capabilities = (['participant', 'relay', 'host'] as const).filter(
    (key) => settings?.capabilities?.[key],
  )
  const peers = peerList.data ?? []

  const net = imNetwork.data
  const reachabilityScope =
    net?.scope === 'direct_https' ||
    net?.scope === 'outbound_only' ||
    net?.scope === 'loopback_only'
      ? net.scope
      : 'loopback_only'

  return (
    <>
      <section className={styles.card}>
        {node.loading && !node.data ? (
          <LoadState t={t} />
        ) : node.error && !node.data ? (
          <LoadState error={node.error} t={t} onRetry={() => void node.reload()} />
        ) : (
          <>
            <div className={styles.nodeHead}>
              <span className={styles.nodeAvatar} aria-hidden="true">
                im
              </span>
              <div className={styles.nodeIdentity}>
                <div className={styles.nodeIdRow}>
                  <code className={styles.nodeIdCode}>{nodeId}</code>
                  <Tag shape="pill" tone="success" dot>
                    {t('在线')}
                  </Tag>
                  {net && (
                    <LocalReachabilityBadge
                      local={{
                        nodeId,
                        actorId: 'main',
                        endpoint: net.effective_endpoint ?? net.public_endpoint ?? '',
                        pairingCode: pairing.data?.pairing_code ?? '',
                        scope: reachabilityScope,
                      }}
                      t={t}
                    />
                  )}
                </div>
                <p className={styles.nodeIdentityNote}>{t('公开身份与可配对能力摘要。')}</p>
              </div>
              <div className={styles.nodeCaps}>
                {capabilities.map((key) => (
                  <Tag tone="accent" key={key}>
                    {t(key === 'participant' ? 'Participant' : key === 'relay' ? 'Relay' : 'Host')}
                  </Tag>
                ))}
              </div>
            </div>

            <div className={styles.nodeMeta}>
              <div className={styles.nodeMetaCell}>
                <span className={styles.nodeMetaLabel}>{t('节点 ID')}</span>
                <code className={styles.nodeMetaValue} title={nodeId}>
                  {nodeId}
                </code>
              </div>
              <div className={styles.nodeMetaCell}>
                <span className={styles.nodeMetaLabel}>{t('公钥')}</span>
                <code className={styles.nodeMetaValue} title={publicKey}>
                  {publicKey}
                </code>
                <CopyButton
                  className={styles.copyButton}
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

            <div className={styles.pairing}>
              <div className={styles.pairingCopy}>
                <b className={styles.pairingTitle}>{t('节点配对包')}</b>
                <small className={styles.pairingHint}>
                  {t('使用节点配对包建立直接好友关系。')}
                </small>
              </div>
              <div className={styles.pairingRow}>
                <input
                  className={styles.monoField}
                  readOnly
                  aria-label={t('Pairing Bundle')}
                  value={pairing.data?.pairing_code ?? ''}
                />
                <CopyButton
                  variant="primary"
                  size="sm"
                  disabled={!pairing.data?.pairing_code}
                  value={pairing.data?.pairing_code ?? ''}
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
              <p className={copyError ? styles.feedbackError : styles.feedback}>
                {copyError || copyNotice}
              </p>
            )}

            {net &&
              (() => {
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
                  <form
                    className={styles.networkSection}
                    onSubmit={(e) => void saveNetworkEndpoint(e)}
                  >
                    <div className={styles.pairing}>
                      <div className={styles.pairingCopy}>
                        <div className={styles.pairingHeading}>
                          <b className={styles.pairingTitle}>{t('跨设备可达端点（可选）')}</b>
                          {endpointSource === 'tunnel' ? (
                            <Tag shape="pill" tone="success" dot>
                              {t('自动 · Cloudflare Tunnel')}
                            </Tag>
                          ) : endpointSource === 'manual' ? (
                            <Tag shape="pill" tone="success" dot>
                              {t('已配置公网 HTTPS')}
                            </Tag>
                          ) : net.relay_connected ? (
                            <Tag tone="accent">{t('自托管中继在线')}</Tag>
                          ) : (
                            <Tag tone="neutral">{t('仅本机回环')}</Tag>
                          )}
                        </div>
                        <small className={styles.pairingHint}>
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
                      <div className={styles.pairingRow}>
                        <input
                          className={styles.monoField}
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
                      <div className={styles.networkCandidates}>
                        <small className={styles.muted}>{t('检测到可用端点候选：')}</small>
                        {net.candidates.map((candidate) => (
                          <button
                            key={candidate.url}
                            type="button"
                            className={styles.chip}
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
                      <p className={networkError ? styles.feedbackError : styles.feedback}>
                        {networkError || networkNotice}
                      </p>
                    )}
                  </form>
                )
              })()}

            <div className={styles.pairInvites}>
              <div className={styles.pairingCopy}>
                <b className={styles.pairingTitle}>{t('一次性好友邀请码')}</b>
                <small className={styles.pairingHint}>
                  {t(
                    '生成限时、限次的邀请码发给对方单向导入；请求仅在本管理端审批，不进入 Agent 上下文。',
                  )}
                </small>
              </div>
              <div className={styles.pairInviteForm}>
                <Input
                  className={styles.inviteNote}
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
                      className={styles.inviteSegmented}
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
                      className={styles.inviteSegmented}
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
              <div className={styles.pairInviteMode}>
                <SegmentedControl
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
                  <small className={styles.muted}>
                    {t('免确认邀请 15 分钟有效、限用 1 次，适合自绑多端。')}
                  </small>
                )}
              </div>
              {inviteError && <p className={styles.feedbackError}>{inviteError}</p>}
              {createdInvite && (
                <div className={styles.pairInviteCreated}>
                  <small className={styles.muted}>
                    {t('一次性邀请码仅展示一次，请复制发给对方：')}
                  </small>
                  <div className={styles.pairingRow}>
                    <input
                      className={styles.monoField}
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
                <ul className={styles.pairList}>
                  {activeInvites.map((inv) => (
                    <li className={styles.pairItem} key={inv.token_id}>
                      <div className={styles.pairRequestMeta}>
                        <b>{inv.label || inv.token_id}</b>
                        <Tag tone="accent">
                          {t(inv.mode === 'auto_accept' ? '免确认' : '需人工确认')}
                        </Tag>
                        <span>
                          {inv.used_count + inv.pending_count}/{inv.max_uses}
                        </span>
                        <span>{format.dateTime(inv.expires_at)}</span>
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
        <section className={`${styles.card} ${styles.pairRequests}`}>
          <div className={styles.sectionTitle}>
            <div className={styles.sectionTitleCopy}>
              <h2 className={styles.sectionHeading}>
                {t('待确认好友请求')}
                <span className={styles.titleCount}>({pendingRequests.length})</span>
              </h2>
              <p className={styles.sectionNote}>
                {t('核对节点 ID、Ed25519 指纹与端点后再同意；拒绝将静默处理。')}
              </p>
            </div>
          </div>
          {requestError && <p className={styles.feedbackError}>{requestError}</p>}
          <ul className={styles.pairList}>
            {pendingRequests.map((req) => {
              const busy = busyRequests.has(req.request_id)
              const reEnableChecked = reEnableChecks.has(req.request_id)
              return (
                <li className={styles.pairItem} key={req.request_id}>
                  <div className={styles.pairRequestBody}>
                    <div className={styles.friendId}>
                      <b className={styles.friendName}>{req.requester_name}</b>
                      <Tag tone="neutral">{t('对方自报')}</Tag>
                      <code className={styles.friendCode}>{req.requester_node_id}</code>
                    </div>
                    <div className={styles.pairRequestMeta}>
                      <span>ed25519 {shortFingerprint(req.requester_public_key)}</span>
                      <span>
                        {req.requester_endpoint ||
                          (req.requester_reachability === 'outbound_only'
                            ? t('仅出站节点（经反向流收信）')
                            : t('未提供直连端点'))}
                      </span>
                      {req.invite_label ? <span>{req.invite_label}</span> : null}
                      <span>{format.dateTime(req.expires_at)}</span>
                    </div>
                    {req.note ? <small className={styles.wrap}>{req.note}</small> : null}
                    {req.loopback_warning ? (
                      <p className={styles.pairWarning}>
                        {t(
                          '远端连接声明了本机回环端点，同意后默认仅信任其入站连接，不保存回环出站地址。',
                        )}
                      </p>
                    ) : null}
                    {req.existing_disabled ? (
                      <label className={styles.pairInviteCheck}>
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
                  <div className={styles.pairRequestActions}>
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

      <section className={styles.card}>
        <div className={styles.sectionTitle}>
          <div className={styles.sectionTitleCopy}>
            <h2 className={styles.sectionHeading}>{t('全局节点策略')}</h2>
            <p className={styles.sectionNote}>{t('这些设置适用于整个 CoWorker 节点。')}</p>
          </div>
        </div>
        <div className={styles.switchGrid}>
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
          <div className={styles.switchCard}>
            <span className={styles.switchCardText}>
              <b className={styles.switchCardTitle}>{t('L0 中继锁')}</b>
              <small className={styles.switchCardNote}>
                {t('锁定后 Agent 不能通过 im:control 修改中继开关。')}
              </small>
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
          <div className={styles.switchCard}>
            <span className={styles.switchCardText}>
              <b className={styles.switchCardTitle}>{t('参与者能力')}</b>
              <small className={styles.switchCardNote}>
                {t('Host 能力启用时服务端会自动启用 Participant。')}
              </small>
            </span>
            <Tag shape="pill" tone={settings?.capabilities.participant ? 'success' : 'neutral'} dot>
              {t(settings?.capabilities.participant ? '启用' : '停用')}
            </Tag>
          </div>
        </div>
        {settingsError && <p className={styles.feedbackError}>{settingsError}</p>}
      </section>

      <section className={styles.card}>
        <div className={styles.sectionTitle}>
          <div className={styles.sectionTitleCopy}>
            <h2 className={styles.sectionHeading}>
              {t('直接好友')}
              {peerList.data ? <span className={styles.titleCount}>({peers.length})</span> : null}
            </h2>
            <p className={styles.sectionNote}>
              {t('添加使用 Pairing Bundle；每个好友仅提供中继转发开关。')}
            </p>
          </div>
          <Button size="sm" onClick={() => void peerList.reload()} disabled={peerList.loading}>
            <Plus size={14} />
            {t('添加好友节点')}
          </Button>
        </div>
        <form className={styles.peerAdd} onSubmit={(e) => void submitPeer(e)}>
          <label className={styles.peerAddField}>
            <span>{t('粘贴 Pairing Bundle 或好友邀请码')}</span>
            <input
              className={styles.textField}
              value={bundle}
              onChange={(event) => setBundle(event.target.value)}
              placeholder={t('粘贴配对包 im-id:v1:... 或好友邀请码 im-pair:v1:...')}
              aria-label={t('粘贴 Pairing Bundle 或好友邀请码')}
            />
          </label>
          {isInviteInput && (
            <label className={styles.peerAddField}>
              <span>{t('打招呼附言（选填）')}</span>
              <input
                className={styles.textField}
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
            className={styles.pairPreview}
            data-pairing-preview={bundlePreview.valid ? bundlePreview.scope : 'invalid'}
          >
            {bundlePreview.valid ? (
              <>
                <div className={styles.pairRequestMeta}>
                  <b>{bundlePreview.name}</b>
                  <code>{bundlePreview.nodeId}</code>
                  <Tag tone="accent">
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
                  <p className={styles.pairWarning}>
                    {t(
                      '此配对码仅包含本机回环地址（127.0.0.1），仅适用于同一台电脑；跨电脑连接请改用对方公网端点或中继。',
                    )}
                  </p>
                )}
                {bundlePreview.warnings.includes('expired') && (
                  <p className={styles.pairWarning}>{t('此邀请码已过期，请联系对方重新生成。')}</p>
                )}
                {bundlePreview.warnings.includes('self_node') && (
                  <p className={styles.pairWarning}>{t('这是本节点的配对码，不能导入自己。')}</p>
                )}
              </>
            ) : (
              <p className={styles.feedbackError}>
                {t('配对码格式不完整或无法识别，请确认完整粘贴。')}
              </p>
            )}
          </div>
        )}
        {(peerError || peerNotice) && (
          <p className={peerError ? styles.feedbackError : styles.feedback}>
            {peerError || peerNotice}
          </p>
        )}
        {peerList.loading && !peerList.data ? (
          <LoadState t={t} />
        ) : peerList.error && !peerList.data ? (
          <LoadState error={peerList.error} t={t} onRetry={() => void peerList.reload()} />
        ) : peers.length ? (
          <DataTable
            label={t('直接好友')}
            className={`${styles.table} ${styles.friendsTable}`}
            scrollClassName={styles.tableScroll}
            rows={peers}
            rowKey={(peer) => peer.node_id}
            empty={null}
            columns={[
              {
                id: 'node',
                header: t('节点'),
                cell: (peer) => (
                  <>
                    <span className={styles.friendId}>
                      <b className={styles.friendName}>
                        {text(peer.display_name, text(peer.name, peer.node_id.slice(0, 12)))}
                      </b>
                      <code className={styles.friendCode} title={peer.node_id}>
                        {peer.node_id}
                      </code>
                    </span>
                    {Array.isArray(peer.endpoints) && peer.endpoints.length > 0 ? (
                      <small className={styles.wrap}>{peer.endpoints.join(', ')}</small>
                    ) : peer.endpoint ? (
                      <small className={styles.wrap}>{peer.endpoint}</small>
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
                      <Tag shape="pill" tone="neutral" dot>
                        {t('已停用')}
                      </Tag>
                    )
                  }
                  if (peer.pairing_state === 'pending_outbound') {
                    return (
                      <Tag shape="pill" tone="accent" dot>
                        {t('等待对方确认')}
                      </Tag>
                    )
                  }
                  if (!peer.online) {
                    return (
                      <Tag shape="pill" tone="neutral" dot>
                        {peer.reachability === 'outbound_only' ? t('反向流离线') : t('不可达')}
                      </Tag>
                    )
                  }
                  if (peer.reverse_connected) {
                    return (
                      <Tag shape="pill" tone="success" dot>
                        {t('反向长连在线')}
                      </Tag>
                    )
                  }
                  return peer.via_node_id || peer.relay_url ? (
                    <Tag shape="pill" tone="accent" dot>
                      {t('中继可达')}
                    </Tag>
                  ) : (
                    <Tag shape="pill" tone="success" dot>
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
                    <span className={styles.tagRow}>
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
                    <span className={styles.muted}>—</span>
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
                      void operatePeer(peer.node_id, () =>
                        imApi.patchPeer(peer.node_id, { allow_relay }),
                      )
                    }}
                  />
                ),
              },
              {
                id: 'actions',
                header: t('操作'),
                cellProps: () => ({ className: styles.rowActions }),
                cell: (peer) => (
                  <>
                    {peer.pairing_state === 'pending_outbound' && (
                      <Button
                        size="sm"
                        disabled={busyPeers.has(peer.node_id)}
                        onClick={() =>
                          void operatePeer(peer.node_id, () =>
                            imApi.resendPeerPairing(peer.node_id),
                          )
                        }
                      >
                        {t('重发申请')}
                      </Button>
                    )}{' '}
                    <Button
                      variant="danger"
                      size="sm"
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
                              await imApi.deletePeer(peer.node_id)
                              onRoomsChanged()
                            })
                          },
                        })
                      }}
                    >
                      <Trash2 size={13} />
                      {t('移除')}
                    </Button>
                  </>
                ),
              },
            ]}
          />
        ) : (
          <EmptyBox label={t('还没有直接好友节点。')} />
        )}
      </section>
    </>
  )
}
