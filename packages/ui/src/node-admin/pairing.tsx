import { adminClass } from './classes.js'
import css from './pairing.module.css'
import { Button, Spinner, Textarea, useToast } from '../primitives/index.js'
import { NoticeBanner } from '../patterns/index.js'
import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import { Copy } from '../icons/index.js'
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react'
import type {
  ErrorCode,
  HumanImIdentity,
  HumanImPeer,
  ImAdminApi,
  PeerProbeResult,
  Translate,
} from './model.js'
import { errorCode, isPeerProbeResult, pairingInput, useOwnedSignal } from './model.js'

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
  const notify = useToast()
  const [copyStatus, setCopyStatus] = useState<'copyFailed'>()
  const [pairError, setPairError] = useState<ErrorCode>()
  const [imported, setImported] = useState<HumanImPeer>()
  const [busy, setBusy] = useState(false)
  const [probing, setProbing] = useState(false)
  const [probeResult, setProbeResult] = useState<PeerProbeResult>()
  const scope = useOwnedSignal()
  const copying = useRef(false)
  const pending = useRef(false)
  const probeSeq = useRef(0)
  const pairing = useMemo(() => pairingInput(code), [code])
  const { tooLong } = pairing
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
        onProbeComplete?.()
      }
    } catch {
      // Probing is advisory: hosts without `probePeer` or transient RPC errors keep the imported peer intact.
    } finally {
      if (!signal.aborted && probeSeq.current === runId) setProbing(false)
    }
  }

  async function copy() {
    const signal = scope.current?.signal
    if (!signal || copying.current) return
    copying.current = true
    setCopyStatus(undefined)
    try {
      await navigator.clipboard.writeText(local.pairingCode)
      if (!signal.aborted) notify({ message: t('pairing.copied') })
    } catch {
      if (!signal.aborted) {
        setShowCode(true)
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
      const paired = await api.pair(pairing.code, signal)
      if (!signal.aborted) {
        setCode('')
        setImported(paired)
        onPaired(paired)
        void probeImported(paired)
      }
    } catch (failure) {
      if (!signal.aborted) setPairError(errorCode(failure))
    } finally {
      pending.current = false
      if (!signal.aborted) setBusy(false)
    }
  }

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
          <div className={css.actions}>
            <Button variant="outline" size="sm" onClick={() => void copy()}>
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
                {t(busy ? 'pairing.importing' : 'pairing.import')}
              </Button>
            </div>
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
          const feedback = probing ? undefined : probeFeedback(probeResult, imported, t)
          return (
            <div
              className={css.resultCard}
              data-probe-status={
                probing ? 'checking' : (probeResult?.error ?? probeResult?.status ?? 'unknown')
              }
            >
              <div className={css.result}>
                <h3 ref={resultHeading} tabIndex={-1} className={css.resultTitle}>
                  {t('pairing.importedPeer', { name: imported.name })}
                </h3>
                <div className={css.resultActions}>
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
                      variant={probeResult?.ok ? 'primary' : 'outline'}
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
