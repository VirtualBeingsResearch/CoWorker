import { adminClass } from './classes.js'
import css from './pairing.module.css'
import {
  Button,
  Input,
  SegmentedControl,
  Spinner,
  Tag,
  Textarea,
  useToast,
} from '../primitives/index.js'
import { NoticeBanner } from '../patterns/index.js'
import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import { Copy } from '../icons/index.js'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react'
import type {
  ErrorCode,
  HumanImIdentity,
  HumanImPeer,
  HumanInboundMode,
  HumanNetworkConfig,
  HumanPairInvite,
  HumanPairInviteCreated,
  HumanReachabilityScope,
  HumanSelfProbeResult,
  ImAdminApi,
  PeerProbeResult,
  Translate,
} from './model.js'
import { errorCode, isPeerProbeResult, pairingInput, useOwnedSignal } from './model.js'
import { parsePairingPreview } from './pairingPreview.js'

const INVITE_PREFIX = 'im-pair:v1:'
const TTL_15M = 15 * 60 * 1000
const TTL_24H = 24 * 60 * 60 * 1000

function probeFeedback(
  result: PeerProbeResult | undefined,
  peer: HumanImPeer,
  t: Translate,
): { tone: 'info' | 'warning' | 'neutral'; message: string; showRelay: boolean } {
  if (!result) return { tone: 'neutral', message: t('peers.probe.unknown'), showRelay: false }
  if (result.ok) {
    return {
      tone: 'info',
      message: t(result.viaHop ? 'peers.probe.onlineViaHop' : 'peers.probe.online'),
      showRelay: false,
    }
  }
  if (result.status === 'disabled') {
    return { tone: 'warning', message: t('peers.probe.disabled'), showRelay: false }
  }
  if (result.error === 'unauthorized') {
    return { tone: 'warning', message: t('peers.probe.unauthorized'), showRelay: false }
  }
  if (result.error === 'unreachable') {
    return {
      tone: 'warning',
      message: t('peers.probe.unreachable', { endpoint: peer.endpoint }),
      showRelay: true,
    }
  }
  if (result.error === 'relay_error') {
    return { tone: 'warning', message: t('peers.probe.relay_error'), showRelay: true }
  }
  if (result.error === 'rejected') {
    return { tone: 'warning', message: t('peers.probe.rejected'), showRelay: false }
  }
  return { tone: 'neutral', message: t('peers.probe.unknown'), showRelay: false }
}

function inviteTimeLeft(expiresAt: string, t: Translate): string {
  const remainingMs = Date.parse(expiresAt) - Date.now()
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return t('peers.invite.status.expired')
  const minutes = Math.max(1, Math.ceil(remainingMs / 60_000))
  if (minutes < 60) return t('peers.invite.leftMinutes', { count: minutes })
  return t('peers.invite.leftHours', { count: Math.ceil(minutes / 60) })
}

function localReachabilityScope(local: HumanImIdentity): HumanReachabilityScope {
  if (local.scope) return local.scope
  if (!local.endpoint) return 'outbound_only'
  return local.endpoint.startsWith('https://') ? 'direct_https' : 'loopback_only'
}

/** The two-step pairing exchange. As `embedded` it renders the two step cards
    inside the connected-peers collapsible area: no page heading and no
    duplicate local node details, which the identity top card already shows. */
export function Pairing({
  local,
  api,
  t,
  onPaired,
  onOpenChat,
  onProbeComplete,
  onIdentityUpdated,
  onOpenRelay,
  embedded = false,
  focusRequest,
}: {
  local: HumanImIdentity
  api: ImAdminApi
  t: Translate
  onPaired: (peer: HumanImPeer) => void
  onOpenChat: (peer: HumanImPeer) => void
  onProbeComplete?: () => void
  onIdentityUpdated?: (identity: HumanImIdentity) => void
  onOpenRelay?: (nodeId: string) => void
  embedded?: boolean
  focusRequest?: number
}) {
  const pageTitle = useId()
  const exportTitle = useId()
  const importTitle = useId()
  const inputHint = useId()
  const inputError = useId()
  const codeRegion = useId()
  const importForm = useRef<HTMLFormElement>(null)
  const importInput = useRef<HTMLTextAreaElement>(null)
  const resultHeading = useRef<HTMLHeadingElement>(null)
  const { guards: guardComposition } = useCompositionGuard(importForm)
  const [showCode, setShowCode] = useState(false)
  const [code, setCode] = useState('')
  const [note, setNote] = useState('')
  const notify = useToast()
  const [copyStatus, setCopyStatus] = useState<'copyFailed'>()
  const [pairError, setPairError] = useState<ErrorCode>()
  const [imported, setImported] = useState<HumanImPeer>()
  const [busy, setBusy] = useState(false)
  const [probing, setProbing] = useState(false)
  const [resending, setResending] = useState(false)
  const [probeResult, setProbeResult] = useState<PeerProbeResult>()

  // One-time / time-limited capability-token invite state.
  const [invitesSupported, setInvitesSupported] = useState(true)
  const [invites, setInvites] = useState<HumanPairInvite[]>([])
  const [inviteLabel, setInviteLabel] = useState('')
  const [inviteTtl, setInviteTtl] = useState<'15m' | '24h'>('15m')
  const [inviteMaxUses, setInviteMaxUses] = useState<'1' | '5' | '10'>('1')
  const [autoAccept, setAutoAccept] = useState(true)
  const [creatingInvite, setCreatingInvite] = useState(false)
  const [inviteError, setInviteError] = useState<ErrorCode>()
  const [createdInvite, setCreatedInvite] = useState<HumanPairInviteCreated>()
  const [revokingId, setRevokingId] = useState<string>()

  // Live local network configuration (replaces startup-only env-var instructions).
  const [networkOpen, setNetworkOpen] = useState(false)
  const [networkSupported, setNetworkSupported] = useState(true)
  const [networkLoading, setNetworkLoading] = useState(false)
  const [networkSaving, setNetworkSaving] = useState(false)
  const [networkConfig, setNetworkConfig] = useState<HumanNetworkConfig>()
  const [networkMode, setNetworkMode] = useState<HumanInboundMode>(local.inboundMode ?? 'auto')
  const [networkEndpoint, setNetworkEndpoint] = useState(local.publicEndpoint ?? '')
  const [networkPort, setNetworkPort] = useState(local.listenPort ? String(local.listenPort) : '')
  const [networkError, setNetworkError] = useState<ErrorCode>()
  const [selfProbing, setSelfProbing] = useState(false)
  const [selfProbeResult, setSelfProbeResult] = useState<HumanSelfProbeResult>()

  const scope = useOwnedSignal()
  const copying = useRef(false)
  const pending = useRef(false)
  const probeSeq = useRef(0)
  const pairing = useMemo(() => pairingInput(code), [code])
  const { tooLong } = pairing
  const isInviteCode = pairing.code.startsWith(INVITE_PREFIX)
  const preview = useMemo(
    () => (tooLong ? null : parsePairingPreview(pairing.code, { localNodeId: local.nodeId })),
    [pairing.code, tooLong, local.nodeId],
  )
  const reachabilityScope = localReachabilityScope(local)

  const loadNetworkConfig = useCallback(async () => {
    const signal = scope.current?.signal
    if (!signal) return
    setNetworkLoading(true)
    setNetworkError(undefined)
    try {
      const cfg = await api.invoke<HumanNetworkConfig>(
        'network.get',
        { detectCandidates: true },
        signal,
      )
      if (!signal.aborted && cfg && typeof cfg === 'object') {
        setNetworkConfig(cfg)
        setNetworkMode(cfg.mode)
        setNetworkEndpoint(cfg.publicEndpoint ?? '')
        setNetworkPort(String(cfg.listenPort))
        setNetworkSupported(true)
      }
    } catch {
      if (!signal.aborted) setNetworkSupported(false)
    } finally {
      if (!signal.aborted) setNetworkLoading(false)
    }
  }, [api, scope])

  async function toggleNetworkPanel() {
    const next = !networkOpen
    setNetworkOpen(next)
    setSelfProbeResult(undefined)
    setNetworkError(undefined)
    if (next) await loadNetworkConfig()
  }

  async function saveNetworkSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const signal = scope.current?.signal
    if (!signal || networkSaving) return
    setNetworkSaving(true)
    setNetworkError(undefined)
    try {
      const patch: Record<string, unknown> = { mode: networkMode }
      if (!networkConfig?.managedByEnv?.endpoint) {
        patch.publicEndpoint =
          networkMode === 'outbound_only' ? null : networkEndpoint.trim() || null
      }
      if (!networkConfig?.managedByEnv?.port && networkPort.trim()) {
        const parsedPort = Number(networkPort.trim())
        if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65_535) {
          setNetworkError('invalid_request')
          setNetworkSaving(false)
          return
        }
        if (parsedPort !== networkConfig?.listenPort) {
          patch.port = parsedPort
        }
      }
      const updated = await api.invoke<{ config: HumanNetworkConfig; identity: HumanImIdentity }>(
        'network.update',
        patch,
        signal,
      )
      if (!signal.aborted) {
        setNetworkConfig((current) => ({
          ...updated.config,
          candidates: current?.candidates ?? updated.config.candidates,
        }))
        setNetworkMode(updated.config.mode)
        setNetworkEndpoint(updated.config.publicEndpoint ?? '')
        setNetworkPort(String(updated.config.listenPort))
        onIdentityUpdated?.(updated.identity)
        notify({ message: t('peers.network.saved') })
      }
    } catch (failure) {
      if (!signal.aborted) setNetworkError(errorCode(failure))
    } finally {
      if (!signal.aborted) setNetworkSaving(false)
    }
  }

  async function probeSelf() {
    const signal = scope.current?.signal
    if (!signal || selfProbing) return
    const target = networkEndpoint.trim()
    if (!target) return
    setSelfProbing(true)
    setSelfProbeResult(undefined)
    try {
      const result = await api.invoke<HumanSelfProbeResult>(
        'network.probeSelf',
        { endpoint: target },
        signal,
      )
      if (!signal.aborted) setSelfProbeResult(result)
    } catch {
      if (!signal.aborted) {
        setSelfProbeResult({
          ok: false,
          endpoint: target,
          checkedAt: new Date().toISOString(),
          error: 'unreachable',
        })
      }
    } finally {
      if (!signal.aborted) setSelfProbing(false)
    }
  }

  const loadInvites = useCallback(async () => {
    const signal = scope.current?.signal
    if (!signal) return
    try {
      const list = await api.invoke<HumanPairInvite[]>('pairInvites.list', {}, signal)
      if (!signal.aborted && Array.isArray(list)) {
        setInvites(list)
        setInvitesSupported(true)
      }
    } catch {
      if (!signal.aborted) setInvitesSupported(false)
    }
  }, [api, scope])

  useEffect(() => {
    void loadInvites()
  }, [loadInvites])

  useEffect(() => {
    if (imported && importForm.current?.contains(document.activeElement)) {
      resultHeading.current?.focus()
    }
  }, [imported])
  useEffect(() => {
    if (!focusRequest) return
    importInput.current?.focus()
    importInput.current?.select()
  }, [focusRequest])

  async function probeImported(target: HumanImPeer) {
    const signal = scope.current?.signal
    if (!signal) return
    const runId = ++probeSeq.current
    setProbing(true)
    setProbeResult(undefined)
    try {
      const raw = await api.invoke<unknown>('probePeer', { nodeId: target.nodeId }, signal)
      if (signal.aborted || probeSeq.current !== runId) return
      if (isPeerProbeResult(raw)) {
        setProbeResult(raw)
        if (raw.ok) {
          setImported((current) =>
            current && current.nodeId === target.nodeId
              ? {
                  ...current,
                  pairingState: undefined,
                  ...(current.pairStatus ? { pairStatus: 'paired' as const } : {}),
                }
              : current,
          )
        }
        onProbeComplete?.()
      }
    } catch {
      // Probing is advisory: hosts without `probePeer` or transient RPC errors keep the imported peer intact.
    } finally {
      if (!signal.aborted && probeSeq.current === runId) setProbing(false)
    }
  }

  async function resendImported(target: HumanImPeer) {
    const signal = scope.current?.signal
    if (!signal || resending) return
    setResending(true)
    setPairError(undefined)
    try {
      const updated = await api.invoke<HumanImPeer>(
        'resendPairingRequest',
        { nodeId: target.nodeId },
        signal,
      )
      if (!signal.aborted) {
        setImported(updated)
        onProbeComplete?.()
      }
    } catch (failure) {
      if (!signal.aborted) setPairError(errorCode(failure))
    } finally {
      if (!signal.aborted) setResending(false)
    }
  }

  async function createInvite() {
    const signal = scope.current?.signal
    if (!signal || creatingInvite) return
    setCreatingInvite(true)
    setInviteError(undefined)
    try {
      const ttlMs = autoAccept || inviteTtl === '15m' ? TTL_15M : TTL_24H
      const maxUses = autoAccept ? 1 : Number(inviteMaxUses)
      const created = await api.invoke<HumanPairInviteCreated>(
        'pairInvites.create',
        {
          ...(inviteLabel.trim() ? { label: inviteLabel.trim() } : {}),
          ttlMs,
          maxUses,
          mode: autoAccept ? 'auto_accept' : 'confirm',
        },
        signal,
      )
      if (!signal.aborted) {
        setCreatedInvite(created)
        setInviteLabel('')
        void loadInvites()
        try {
          await navigator.clipboard.writeText(created.inviteCode)
          if (!signal.aborted) notify({ message: t('peers.invite.copied') })
        } catch {
          // Display remains visible for manual copy.
        }
      }
    } catch (failure) {
      if (!signal.aborted) setInviteError(errorCode(failure))
    } finally {
      if (!signal.aborted) setCreatingInvite(false)
    }
  }

  async function revokeInvite(tokenId: string) {
    const signal = scope.current?.signal
    if (!signal || revokingId) return
    setRevokingId(tokenId)
    try {
      await api.invoke('pairInvites.revoke', { tokenId }, signal)
      if (!signal.aborted) {
        setCreatedInvite((current) => (current?.invite.tokenId === tokenId ? undefined : current))
        void loadInvites()
      }
    } catch (failure) {
      if (!signal.aborted) setInviteError(errorCode(failure))
    } finally {
      if (!signal.aborted) setRevokingId(undefined)
    }
  }

  async function copyText(value: string, successKey: string) {
    const signal = scope.current?.signal
    if (!signal || copying.current) return
    copying.current = true
    setCopyStatus(undefined)
    try {
      await navigator.clipboard.writeText(value)
      if (!signal.aborted) notify({ message: t(successKey) })
    } catch {
      if (!signal.aborted) {
        if (value === local.pairingCode) setShowCode(true)
        setCopyStatus('copyFailed')
      }
    } finally {
      copying.current = false
    }
  }

  async function pair(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const signal = scope.current?.signal
    if (!signal || pending.current || tooLong || !pairing.code) return
    pending.current = true
    setBusy(true)
    setPairError(undefined)
    setImported(undefined)
    setProbeResult(undefined)
    setProbing(false)
    probeSeq.current += 1
    try {
      const paired = await api.pair(
        pairing.code,
        signal,
        isInviteCode && note.trim() ? note.trim() : undefined,
      )
      if (!signal.aborted) {
        setCode('')
        setNote('')
        setImported(paired)
        onPaired(paired)
        if (!paired.pairStatus) {
          void probeImported(paired)
        }
      }
    } catch (failure) {
      if (!signal.aborted) setPairError(errorCode(failure))
    } finally {
      pending.current = false
      if (!signal.aborted) setBusy(false)
    }
  }

  const activeInvites = invites.filter(
    (item) => item.status === 'active' || item.status === 'claimed',
  )

  // The embedded variant reuses the peer-facing step copy; the standalone page
  // keeps the older pairing keys for hosts that still render it unembedded.
  const stepKey = embedded ? 'peers.pairing' : 'pairing'
  const content = (
    <div className={css.pairing}>
      <div className={css.steps}>
        <section className={css.step} aria-labelledby={exportTitle}>
          <h3 id={exportTitle} className={css.stepTitle}>
            {`1. ${t(`${stepKey}.exportTitle`)}`}
          </h3>
          <p className={css.stepHelp}>{t(`${stepKey}.exportHelp`)}</p>

          {invitesSupported && (
            <div className={css.inviteBuilder} data-pair-invite-builder="">
              <div className={css.inviteRow}>
                <Input
                  className={css.inviteField}
                  value={inviteLabel}
                  maxLength={80}
                  readOnly={creatingInvite}
                  aria-label={t('peers.invite.labelPlaceholder')}
                  placeholder={t('peers.invite.labelPlaceholder')}
                  onChange={(event) => setInviteLabel(event.currentTarget.value)}
                />
                {!autoAccept && (
                  <>
                    <SegmentedControl
                      className={css.inviteSegmented}
                      label={t('peers.invite.ttlLabel')}
                      value={inviteTtl}
                      onChange={(next) => setInviteTtl(next === '24h' ? '24h' : '15m')}
                      options={[
                        { value: '15m', label: t('peers.invite.ttl15m') },
                        { value: '24h', label: t('peers.invite.ttl24h') },
                      ]}
                    />
                    <SegmentedControl
                      className={css.inviteSegmented}
                      label={t('peers.invite.usesLabel')}
                      value={inviteMaxUses}
                      onChange={(next) =>
                        setInviteMaxUses(next === '5' || next === '10' ? next : '1')
                      }
                      options={[
                        { value: '1', label: t('peers.invite.uses1') },
                        { value: '5', label: t('peers.invite.uses5') },
                        { value: '10', label: t('peers.invite.uses10') },
                      ]}
                    />
                  </>
                )}
                <Button
                  variant="primary"
                  disabled={creatingInvite}
                  data-pair-invite-create=""
                  onClick={() => void createInvite()}
                >
                  {t(creatingInvite ? 'peers.invite.creating' : 'peers.invite.create')}
                </Button>
              </div>
              <div className={css.inviteRow}>
                <SegmentedControl
                  className={css.inviteMode}
                  label={t('peers.invite.modeLabel')}
                  value={autoAccept ? 'auto' : 'confirm'}
                  disabled={creatingInvite}
                  onChange={(next) => {
                    const auto = next === 'auto'
                    setAutoAccept(auto)
                    if (auto) {
                      setInviteTtl('15m')
                      setInviteMaxUses('1')
                    }
                  }}
                  options={[
                    { value: 'auto', label: t('peers.invite.modeAuto') },
                    { value: 'confirm', label: t('peers.invite.modeConfirm') },
                  ]}
                />
                {autoAccept && <p className={css.hint}>{t('peers.invite.autoHint')}</p>}
              </div>
              {inviteError && (
                <p className={css.copyError} role="alert">
                  {t(`error.${inviteError}`)}
                </p>
              )}
              {createdInvite && (
                <div className={css.inviteCreated} data-pair-invite-created="">
                  <div className={css.inviteCreatedHead}>
                    <span>{t('peers.invite.createdHint')}</span>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void copyText(createdInvite.inviteCode, 'peers.invite.copied')}
                    >
                      <Copy size={14} />
                      {t('peers.invite.copyCode')}
                    </Button>
                  </div>
                  <Textarea
                    className={css.code}
                    readOnly
                    dir="ltr"
                    rows={2}
                    value={createdInvite.inviteCode}
                    aria-label={t('peers.invite.codeField')}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                </div>
              )}
              {activeInvites.length > 0 && (
                <ul className={css.inviteList} aria-label={t('peers.invite.activeList')}>
                  {activeInvites.map((item) => (
                    <li key={item.tokenId} className={css.inviteItem}>
                      <span className={css.inviteMeta}>
                        <span className={css.inviteLabel}>
                          {item.label || item.tokenId.slice(0, 12)}
                        </span>
                        <Tag tone={item.mode === 'auto_accept' ? 'accent' : 'neutral'}>
                          {t(
                            item.mode === 'auto_accept'
                              ? 'peers.invite.modeAuto'
                              : 'peers.invite.modeConfirm',
                          )}
                        </Tag>
                        <span>
                          {t('peers.invite.usage', {
                            used: item.usedCount + item.pendingCount,
                            max: item.maxUses,
                          })}
                        </span>
                        <span>{inviteTimeLeft(item.expiresAt, t)}</span>
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={revokingId === item.tokenId}
                        onClick={() => void revokeInvite(item.tokenId)}
                      >
                        {t('peers.invite.revoke')}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className={css.reachabilityBar} data-network-reachability="">
            <div className={css.reachabilityHead}>
              <div className={css.reachabilityMeta}>
                <Tag tone={reachabilityScope === 'direct_https' ? 'accent' : 'neutral'}>
                  {t(
                    reachabilityScope === 'direct_https'
                      ? 'peers.network.scopeDirect'
                      : reachabilityScope === 'outbound_only'
                        ? 'peers.network.scopeOutbound'
                        : 'peers.network.scopeLoopback',
                  )}
                </Tag>
                {local.endpoint ? (
                  <span className={css.reachabilityEndpoint}>
                    <bdi>{local.endpoint}</bdi>
                  </span>
                ) : (
                  <span className={css.reachabilityEndpoint}>
                    {t('peers.network.noInboundEndpoint')}
                  </span>
                )}
              </div>
              {networkSupported && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-network-config-toggle=""
                  aria-expanded={networkOpen}
                  onClick={() => void toggleNetworkPanel()}
                >
                  {t(networkOpen ? 'peers.network.closeConfig' : 'peers.network.configure')}
                </Button>
              )}
            </div>
            <p className={css.localHint}>
              {t(
                reachabilityScope === 'direct_https'
                  ? 'peers.network.hintDirect'
                  : reachabilityScope === 'outbound_only'
                    ? 'peers.network.hintOutbound'
                    : 'peers.network.hintLoopback',
              )}
            </p>
            {networkOpen && networkSupported && (
              <form
                className={css.networkForm}
                data-network-config-panel=""
                onSubmit={(event) => void saveNetworkSettings(event)}
              >
                {networkLoading && !networkConfig ? (
                  <p className={css.probeChecking} role="status">
                    <Spinner size={14} label={t('peers.network.loading')} />
                    <span>{t('peers.network.loading')}</span>
                  </p>
                ) : (
                  <>
                    <div className={css.networkRow}>
                      <SegmentedControl
                        label={t('peers.network.modeLabel')}
                        value={networkMode}
                        disabled={networkSaving}
                        onChange={(next) => {
                          const mode =
                            next === 'direct_https' || next === 'outbound_only' ? next : 'auto'
                          setNetworkMode(mode)
                          setNetworkError(undefined)
                        }}
                        options={[
                          { value: 'auto', label: t('peers.network.modeAuto') },
                          { value: 'outbound_only', label: t('peers.network.modeOutbound') },
                          { value: 'direct_https', label: t('peers.network.modeDirect') },
                        ]}
                      />
                    </div>
                    {networkMode !== 'outbound_only' && (
                      <div className={css.networkFieldGroup}>
                        <div className={css.networkInputRow}>
                          <Input
                            className={css.networkField}
                            type="url"
                            dir="ltr"
                            value={networkEndpoint}
                            readOnly={
                              networkSaving || Boolean(networkConfig?.managedByEnv?.endpoint)
                            }
                            aria-label={t('peers.network.endpointLabel')}
                            placeholder={t('peers.network.endpointPlaceholder')}
                            onChange={(event) => {
                              setNetworkEndpoint(event.currentTarget.value)
                              setSelfProbeResult(undefined)
                              setNetworkError(undefined)
                            }}
                          />
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={selfProbing || !networkEndpoint.trim()}
                            data-network-probe-self=""
                            onClick={() => void probeSelf()}
                          >
                            {t(selfProbing ? 'peers.network.probing' : 'peers.network.probeSelf')}
                          </Button>
                        </div>
                        {networkConfig?.managedByEnv?.endpoint && (
                          <p className={css.localHint}>{t('peers.network.envManagedEndpoint')}</p>
                        )}
                        {Array.isArray(networkConfig?.candidates) &&
                          networkConfig.candidates.length > 0 && (
                            <div className={css.candidateRow}>
                              <span className={css.candidateLabel}>
                                {t('peers.network.candidates')}
                              </span>
                              {networkConfig.candidates.map((candidate) => (
                                <Button
                                  key={candidate.url}
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  disabled={
                                    networkSaving || Boolean(networkConfig.managedByEnv?.endpoint)
                                  }
                                  onClick={() => {
                                    setNetworkEndpoint(candidate.url)
                                    setNetworkMode('direct_https')
                                    setSelfProbeResult(undefined)
                                  }}
                                >
                                  {candidate.label}
                                </Button>
                              ))}
                            </div>
                          )}
                        {selfProbeResult && (
                          <NoticeBanner tone={selfProbeResult.ok ? 'info' : 'warning'}>
                            {t(
                              selfProbeResult.ok
                                ? 'peers.network.probeOk'
                                : `peers.network.probeError.${selfProbeResult.error ?? 'unreachable'}`,
                            )}
                          </NoticeBanner>
                        )}
                      </div>
                    )}
                    <div className={css.networkPortRow}>
                      <Input
                        className={css.networkPortInput}
                        inputMode="numeric"
                        dir="ltr"
                        value={networkPort}
                        readOnly={networkSaving || Boolean(networkConfig?.managedByEnv?.port)}
                        aria-label={t('peers.network.portLabel')}
                        placeholder={t('peers.network.portPlaceholder')}
                        onChange={(event) => {
                          setNetworkPort(event.currentTarget.value.replace(/[^0-9]/g, ''))
                          setNetworkError(undefined)
                        }}
                      />
                      <span className={css.localHint}>
                        {t(
                          networkConfig?.managedByEnv?.port
                            ? 'peers.network.envManagedPort'
                            : 'peers.network.portHint',
                        )}
                      </span>
                    </div>
                    {networkError && (
                      <p className={css.copyError} role="alert">
                        {t(`error.${networkError}`)}
                      </p>
                    )}
                    <div className={css.actions}>
                      <Button
                        type="submit"
                        variant="primary"
                        size="sm"
                        disabled={networkSaving}
                        data-network-save=""
                      >
                        {t(networkSaving ? 'peers.network.saving' : 'peers.network.save')}
                      </Button>
                    </div>
                  </>
                )}
              </form>
            )}
          </div>

          <details className={css.staticBlock}>
            <summary className={css.staticSummary}>{t('peers.pairing.staticSummary')}</summary>
            <div className={css.actions}>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void copyText(local.pairingCode, 'pairing.copied')}
              >
                <Copy size={16} />
                {t('pairing.copy')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={showCode}
                aria-controls={showCode ? codeRegion : undefined}
                onClick={() => setShowCode((open) => !open)}
              >
                {t(
                  embedded
                    ? showCode
                      ? 'peers.pairing.hideCode'
                      : 'peers.pairing.showCode'
                    : 'pairing.showCode',
                )}
              </Button>
            </div>
            {copyStatus && (
              <p className={css.copyError} role="alert">
                {t(`pairing.${copyStatus}`)}
              </p>
            )}
            {showCode && (
              <Textarea
                id={codeRegion}
                className={css.code}
                readOnly
                dir="ltr"
                value={local.pairingCode}
                rows={3}
                aria-label={t('pairing.localCode')}
                onFocus={(event) => event.currentTarget.select()}
              />
            )}
          </details>
        </section>

        <section className={css.step} aria-labelledby={importTitle}>
          <h3 id={importTitle} className={css.stepTitle}>
            {`2. ${t(`${stepKey}.importTitle`)}`}
          </h3>
          <p id={inputHint} className={css.stepHelp}>
            {t(`${stepKey}.importHelp`)}
          </p>
          <form ref={importForm} className={css.importForm} onSubmit={(event) => void pair(event)}>
            <div className={css.importRow}>
              <Textarea
                ref={importInput}
                className={css.importInput}
                data-pairing-import=""
                rows={1}
                wrap="off"
                dir="ltr"
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                readOnly={busy}
                placeholder={embedded ? t('peers.pairing.placeholder') : undefined}
                aria-label={t(`${stepKey}.remoteCode`)}
                aria-invalid={tooLong || pairError ? true : undefined}
                aria-describedby={tooLong || pairError ? `${inputHint} ${inputError}` : inputHint}
                value={code}
                onKeyDown={(event) => {
                  if (guardComposition(event.nativeEvent)) return
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault()
                    importForm.current?.requestSubmit()
                  }
                }}
                onChange={(event) => {
                  setCode(event.target.value.replace(/[\r\n]+/g, ''))
                  setPairError(undefined)
                  setImported(undefined)
                  setProbeResult(undefined)
                  setProbing(false)
                  probeSeq.current += 1
                }}
              />
              <Button
                className={css.importButton}
                type="submit"
                variant="primary"
                size="sm"
                aria-disabled={busy || !pairing.code || tooLong}
              >
                {t(
                  busy
                    ? 'pairing.importing'
                    : isInviteCode
                      ? 'peers.invite.sendRequest'
                      : 'pairing.import',
                )}
              </Button>
            </div>
            {isInviteCode && (
              <Input
                className={css.noteInput}
                data-pairing-note=""
                maxLength={160}
                readOnly={busy}
                aria-label={t('peers.invite.notePlaceholder')}
                placeholder={t('peers.invite.notePlaceholder')}
                value={note}
                onChange={(event) => setNote(event.currentTarget.value)}
              />
            )}
            {preview && (
              <div
                className={css.previewCard}
                data-pairing-preview={preview.valid ? preview.scope : 'invalid'}
              >
                {preview.valid ? (
                  <>
                    <div className={css.previewHead}>
                      <span className={css.previewName}>{preview.name}</span>
                      <Tag tone={preview.kind === 'invite' ? 'accent' : 'neutral'}>
                        {t(
                          preview.kind === 'invite'
                            ? 'peers.preview.kindInvite'
                            : 'peers.preview.kindBundle',
                        )}
                      </Tag>
                      <Tag tone={preview.scope === 'direct_https' ? 'accent' : 'neutral'}>
                        {t(`peers.preview.scope.${preview.scope}`)}
                      </Tag>
                      {preview.expiresAt && (
                        <span className={css.previewMeta}>
                          {inviteTimeLeft(preview.expiresAt, t)}
                        </span>
                      )}
                    </div>
                    <div className={css.previewMetaRow}>
                      <code>{preview.nodeId}</code>
                      <span>ed25519 {preview.fingerprint}</span>
                      {preview.endpoint && (
                        <span className={css.previewEndpoint}>
                          <bdi>{preview.endpoint}</bdi>
                        </span>
                      )}
                    </div>
                    {preview.warnings.map((warning) => (
                      <NoticeBanner
                        key={warning}
                        tone={warning === 'expired' || warning === 'self_node' ? 'warning' : 'info'}
                      >
                        {t(`peers.preview.warning.${warning}`)}
                      </NoticeBanner>
                    ))}
                  </>
                ) : (
                  <p className={css.localHint}>{t('peers.preview.invalid')}</p>
                )}
              </div>
            )}
            {(tooLong || pairError) && (
              <p id={inputError} className={css.importError} role="alert">
                {t(tooLong ? 'pairing.tooLong' : `error.${pairError}`)}
              </p>
            )}
          </form>
        </section>
      </div>
      {imported &&
        (() => {
          const inviteOutcome = imported.pairStatus
          const feedback = probing
            ? undefined
            : probeResult
              ? probeFeedback(probeResult, imported, t)
              : inviteOutcome === 'paired'
                ? {
                    tone: 'info' as const,
                    message: t('peers.invite.resultPaired'),
                    showRelay: false,
                  }
                : inviteOutcome === 'pending'
                  ? {
                      tone: 'info' as const,
                      message: t('peers.invite.resultPending'),
                      showRelay: false,
                    }
                  : inviteOutcome === 'unreachable'
                    ? {
                        tone: 'warning' as const,
                        message: t('peers.invite.resultUnreachable', {
                          endpoint: imported.endpoint || '—',
                        }),
                        showRelay: true,
                      }
                    : probeFeedback(probeResult, imported, t)
          const isPendingApproval =
            imported.pairingState === 'pending_outbound' &&
            inviteOutcome !== 'paired' &&
            !probeResult?.ok
          return (
            <div
              className={css.resultCard}
              data-probe-status={
                probing
                  ? 'checking'
                  : (probeResult?.error ?? probeResult?.status ?? inviteOutcome ?? 'unknown')
              }
            >
              <div className={css.result}>
                <h3 ref={resultHeading} tabIndex={-1} className={css.resultTitle}>
                  {t('pairing.importedPeer', { name: imported.name })}
                </h3>
                <div className={css.resultActions}>
                  {isPendingApproval && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={resending}
                      onClick={() => void resendImported(imported)}
                    >
                      {t(resending ? 'peers.invite.resending' : 'peers.invite.resend')}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={probing}
                    aria-busy={probing || undefined}
                    onClick={() => void probeImported(imported)}
                  >
                    {t(probing ? 'peers.probing' : 'peers.probe.retry')}
                  </Button>
                  {feedback?.showRelay && onOpenRelay && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => onOpenRelay(imported.nodeId)}
                    >
                      {t('peers.probe.openRelay')}
                    </Button>
                  )}
                  {imported.actors.length > 0 && (
                    <Button
                      size="sm"
                      variant={
                        probeResult?.ok || inviteOutcome === 'paired' ? 'primary' : 'outline'
                      }
                      onClick={() => onOpenChat(imported)}
                    >
                      {t('conversations.openChat')}
                    </Button>
                  )}
                </div>
              </div>
              {probing ? (
                <p className={css.probeChecking} role="status">
                  <Spinner size={14} label={t('peers.probe.checking')} />
                  <span>{t('peers.probe.checking')}</span>
                </p>
              ) : (
                feedback && <NoticeBanner tone={feedback.tone}>{feedback.message}</NoticeBanner>
              )}
            </div>
          )
        })()}
    </div>
  )

  if (embedded) return <div className={adminClass('admin-surface')}>{content}</div>
  return (
    <section className={`${adminClass('admin-surface')} ${css.page}`} aria-labelledby={pageTitle}>
      <header className={css.pageHeading}>
        <h1 id={pageTitle} className={css.pageTitle}>
          {t('pairing.title')}
        </h1>
        <p className={css.pageDescription}>{t('pairing.description')}</p>
      </header>
      {content}
      <details className={css.nodeDetails}>
        <summary>{t('pairing.thisNode')}</summary>
        <dl className={css.identity}>
          <div>
            <dt>{t('pairing.nodeId')}</dt>
            <dd>
              <bdi>{local.nodeId}</bdi>
            </dd>
          </div>
          <div>
            <dt>{t('pairing.actorId')}</dt>
            <dd>
              <bdi>{local.actorId}</bdi>
            </dd>
          </div>
          <div>
            <dt>{t('pairing.endpoint')}</dt>
            <dd>
              <bdi>{local.endpoint}</bdi>
            </dd>
          </div>
        </dl>
      </details>
    </section>
  )
}
