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
  HumanPairInvite,
  HumanPairInviteCreated,
  ImAdminApi,
  PeerProbeResult,
  Translate,
} from './model.js'
import { errorCode, isPeerProbeResult, pairingInput, useOwnedSignal } from './model.js'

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

  const scope = useOwnedSignal()
  const copying = useRef(false)
  const pending = useRef(false)
  const probeSeq = useRef(0)
  const pairing = useMemo(() => pairingInput(code), [code])
  const { tooLong } = pairing
  const isInviteCode = pairing.code.startsWith(INVITE_PREFIX)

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

          <div className={css.staticBlock}>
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
            {local.endpoint.startsWith('http:') && (
              <p className={css.localHint}>{t('pairing.localOnly')}</p>
            )}
          </div>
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
