import { adminClass } from './classes.js'
import css from './pairing.module.css'
import {
  Button,
  DisclosureRow,
  Field,
  Input,
  SegmentedControl,
  Spinner,
  TabPanel,
  Tabs,
  Tag,
  Textarea,
  useToast,
} from '../primitives/index.js'
import { CopyButton, NoticeBanner, useConfirm } from '../patterns/index.js'
import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react'
import { LocalReachabilityBadge, localReachabilityScope } from './networkDrawer.js'
import type {
  ErrorCode,
  HumanImIdentity,
  HumanImPeer,
  HumanPairInvite,
  HumanPairInviteCreated,
  ImAdminApi,
  PeerProbeResult,
  Translate,
} from './model.js'
import { errorCode, isPeerProbeResult, pairingInput, useOwnedSignal } from './model.js'
import { parsePairingPreview } from './pairingPreview.js'

const INVITE_PREFIX = 'im-pair:v1:'
const TTL_15M = 15 * 60 * 1000
const TTL_24H = 24 * 60 * 60 * 1000

type PairingTab = 'import' | 'invite'

function probeFeedback(
  result: PeerProbeResult | undefined,
  peer: HumanImPeer,
  t: Translate,
): { tone: 'success' | 'info' | 'warning' | 'neutral'; message: string; showRelay: boolean } {
  if (!result) return { tone: 'neutral', message: t('peers.probe.unknown'), showRelay: false }
  if (result.ok) {
    return {
      tone: 'success',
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

/** The pairing exchange. As `embedded` it renders inside the centered pairing
    Dialog with Import / Create-invite tabs; standalone hosts still get the full
    page layout with node identity details. */
export function Pairing({
  local,
  api,
  t,
  onPaired,
  onOpenChat,
  onProbeComplete,
  onOpenRelay,
  onOpenNetworkSettings,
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
  onOpenNetworkSettings?: () => void
  embedded?: boolean
  focusRequest?: number
}) {
  const pageTitle = useId()
  const tabsId = useId()
  const codeRegion = useId()
  const importForm = useRef<HTMLFormElement>(null)
  const importInput = useRef<HTMLTextAreaElement>(null)
  const resultHeading = useRef<HTMLHeadingElement>(null)
  const { guards: guardComposition } = useCompositionGuard(importForm)
  const notify = useToast()
  const confirm = useConfirm()
  const [tab, setTab] = useState<PairingTab>('import')
  const [showCode, setShowCode] = useState(false)
  const [code, setCode] = useState('')
  const [note, setNote] = useState('')
  const [copyFailed, setCopyFailed] = useState(false)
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

  const scope = useOwnedSignal()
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
    if (!embedded && !focusRequest) return
    if (tab !== 'import') return
    importInput.current?.focus()
    if (focusRequest) importInput.current?.select()
  }, [embedded, focusRequest, tab])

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
      // Probing is advisory: hosts without `probePeer` keep the imported peer intact.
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
      const code = errorCode(failure)
      if (!signal.aborted) setInviteError(code)
      throw new Error(t(`error.${code}`), { cause: failure })
    } finally {
      if (!signal.aborted) setRevokingId(undefined)
    }
  }

  function requestRevokeInvite(item: HumanPairInvite) {
    const name = item.label || item.tokenId.slice(0, 12)
    void confirm({
      title: t('peers.invite.revokeConfirmTitle', { name }),
      description: t('peers.invite.revokeConfirmDesc'),
      tone: 'danger',
      confirmLabel: t('peers.invite.revoke'),
      onConfirm: () => revokeInvite(item.tokenId),
      formatError: (caught) => (caught instanceof Error ? caught.message : t('error.unavailable')),
    })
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
  const stepKey = embedded ? 'peers.pairing' : 'pairing'
  const importErrorMessage = tooLong
    ? t('pairing.tooLong')
    : pairError
      ? t(`error.${pairError}`)
      : undefined

  const importSection = (
    <div className={css.tabBody}>
      <form ref={importForm} className={css.importForm} onSubmit={(event) => void pair(event)}>
        <Field
          label={t(`${stepKey}.importTitle`)}
          hint={t(`${stepKey}.importHelp`)}
          error={importErrorMessage}
        >
          {(control) => (
            <div className={css.importRow}>
              <Textarea
                {...control}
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
          )}
        </Field>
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
                    <span className={css.previewMeta}>{inviteTimeLeft(preview.expiresAt, t)}</span>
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
      </form>

      {imported &&
        (() => {
          const inviteOutcome = imported.pairStatus
          const feedback = probing
            ? undefined
            : probeResult
              ? probeFeedback(probeResult, imported, t)
              : inviteOutcome === 'paired'
                ? {
                    tone: 'success' as const,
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

  const inviteSection = (
    <div className={css.tabBody}>
      <div className={css.reachabilityBar}>
        <div className={css.reachabilityHead}>
          <div className={css.reachabilityMeta}>
            <LocalReachabilityBadge local={local} t={t} />
            <span className={css.reachabilityEndpoint}>
              <bdi>{local.endpoint || t('peers.network.noInboundEndpoint')}</bdi>
            </span>
          </div>
          {onOpenNetworkSettings && (
            <Button type="button" variant="outline" size="sm" onClick={onOpenNetworkSettings}>
              {t('peers.network.configure')}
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
      </div>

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
            <Button
              variant="primary"
              size="sm"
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
                  onChange={(next) => setInviteMaxUses(next === '5' || next === '10' ? next : '1')}
                  options={[
                    { value: '1', label: t('peers.invite.uses1') },
                    { value: '5', label: t('peers.invite.uses5') },
                    { value: '10', label: t('peers.invite.uses10') },
                  ]}
                />
              </>
            )}
          </div>
          {autoAccept && <p className={css.localHint}>{t('peers.invite.autoHint')}</p>}
          {inviteError && (
            <NoticeBanner tone="danger" role="alert">
              {t(`error.${inviteError}`)}
            </NoticeBanner>
          )}
          {createdInvite && (
            <div className={css.inviteCreated} data-pair-invite-created="">
              <div className={css.inviteCreatedHead}>
                <span>{t('peers.invite.createdHint')}</span>
                <CopyButton
                  variant="outline"
                  size="sm"
                  value={createdInvite.inviteCode}
                  label={t('peers.invite.copyCode')}
                  copiedLabel={t('copy.copied')}
                  failedLabel={t('copy.failed')}
                  onCopied={() => notify({ message: t('peers.invite.copied') })}
                />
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
                    onClick={() => requestRevokeInvite(item)}
                  >
                    {t('peers.invite.revoke')}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <DisclosureRow className={css.staticBlock} summary={t('peers.pairing.staticSummary')}>
        <p className={css.stepHelp}>{t(`${stepKey}.exportHelp`)}</p>
        <div className={css.actions}>
          <CopyButton
            variant="outline"
            size="sm"
            value={local.pairingCode}
            label={t('pairing.copy')}
            copiedLabel={t('copy.copied')}
            failedLabel={t('copy.failed')}
            onCopied={() => {
              setCopyFailed(false)
              notify({ message: t('pairing.copied') })
            }}
            onError={() => {
              setShowCode(true)
              setCopyFailed(true)
            }}
          />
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
        {copyFailed && (
          <p className={css.copyError} role="alert">
            {t('pairing.copyFailed')}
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
      </DisclosureRow>
    </div>
  )

  const content = (
    <div className={css.pairing}>
      <Tabs
        tabsId={tabsId}
        label={t('peers.pairing.tabsLabel')}
        value={tab}
        onChange={setTab}
        options={[
          { value: 'import', label: t('peers.pairing.tabImport') },
          {
            value: 'invite',
            label: t('peers.pairing.tabInvite'),
            count: activeInvites.length > 0 ? activeInvites.length : undefined,
          },
        ]}
      />
      <TabPanel tabsId={tabsId} value="import" active={tab === 'import'}>
        {importSection}
      </TabPanel>
      <TabPanel tabsId={tabsId} value="invite" active={tab === 'invite'}>
        {inviteSection}
      </TabPanel>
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
      <DisclosureRow className={css.nodeDetails} summary={t('pairing.thisNode')}>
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
      </DisclosureRow>
    </section>
  )
}
