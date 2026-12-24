import { adminClass } from './classes.js'
import { StepFlow, StepItem } from '../patterns/index.js'
import { Button, Textarea } from '../primitives/index.js'
import { useToast } from '../primitives/index.js'
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react'
import type { ErrorCode, HumanImIdentity, HumanImPeer, ImAdminApi, Translate } from './model.js'
import { errorCode, pairingInput, useOwnedSignal } from './model.js'

/** The two-step pairing exchange. As `embedded` it renders inside the
    connected-peers collapsible area: no page heading and no duplicate local
    node details, which the identity top card already shows. */
export function Pairing({
  local,
  api,
  t,
  onPaired,
  onOpenChat,
  embedded = false,
  focusRequest,
}: {
  local: HumanImIdentity
  api: ImAdminApi
  t: Translate
  onPaired: (peer: HumanImPeer) => void
  onOpenChat: (peer: HumanImPeer) => void
  embedded?: boolean
  focusRequest?: number
}) {
  const title = useId()
  const inputHint = useId()
  const inputError = useId()
  const importForm = useRef<HTMLFormElement>(null)
  const importInput = useRef<HTMLTextAreaElement>(null)
  const resultHeading = useRef<HTMLHeadingElement>(null)
  const [showCode, setShowCode] = useState(false)
  const [code, setCode] = useState('')
  const notify = useToast()
  const [copyStatus, setCopyStatus] = useState<'copyFailed'>()
  const [pairError, setPairError] = useState<ErrorCode>()
  const [imported, setImported] = useState<HumanImPeer>()
  const [busy, setBusy] = useState(false)
  const scope = useOwnedSignal()
  const copying = useRef(false)
  const pending = useRef(false)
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
    try {
      const paired = await api.pair(pairing.code, signal)
      if (!signal.aborted) {
        setCode('')
        setImported(paired)
        onPaired(paired)
      }
    } catch (failure) {
      if (!signal.aborted) setPairError(errorCode(failure))
    } finally {
      pending.current = false
      if (!signal.aborted) setBusy(false)
    }
  }

  const content = (
    <div className={adminClass('cwim-pairing')}>
      <StepFlow variant="cards" className={adminClass('cwim-steps')}>
        <StepItem>
          <h2>{t(embedded ? 'peers.pairing.exportTitle' : 'pairing.exportTitle')}</h2>
          <p className={adminClass('cwim-muted')}>
            {t(embedded ? 'peers.pairing.exportHelp' : 'pairing.exportHelp')}
          </p>
          {local.endpoint.startsWith('http:') && (
            <p className={adminClass('cwim-muted')}>{t('pairing.localOnly')}</p>
          )}
          <Button onClick={() => void copy()}>{t('pairing.copy')}</Button>
          <p
            className={adminClass(copyStatus === 'copyFailed' ? 'cwim-error' : 'cwim-muted')}
            role="status"
          >
            {copyStatus && t(`pairing.${copyStatus}`)}
          </p>
          <details open={showCode} onToggle={(event) => setShowCode(event.currentTarget.open)}>
            <summary>{t(embedded ? 'peers.pairing.showCode' : 'pairing.showCode')}</summary>
            <label className={adminClass('cwim-field')}>
              {t('pairing.localCode')}
              <Textarea
                readOnly
                dir="ltr"
                value={local.pairingCode}
                rows={3}
                onFocus={(event) => event.currentTarget.select()}
              />
            </label>
          </details>
        </StepItem>
        <StepItem>
          <h2>{t(embedded ? 'peers.pairing.importTitle' : 'pairing.importTitle')}</h2>
          <form ref={importForm} onSubmit={(event) => void pair(event)}>
            <p id={inputHint} className={adminClass('cwim-muted')}>
              {t(embedded ? 'peers.pairing.importHelp' : 'pairing.importHelp')}
            </p>
            <label className={adminClass('cwim-field')}>
              {t(embedded ? 'peers.pairing.remoteCode' : 'pairing.remoteCode')}
              <Textarea
                ref={importInput}
                data-pairing-import=""
                value={code}
                rows={3}
                dir="ltr"
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                readOnly={busy}
                aria-invalid={tooLong || pairError === 'invalid_pairing'}
                aria-describedby={tooLong || pairError ? `${inputHint} ${inputError}` : inputHint}
                onChange={(event) => {
                  setCode(event.target.value)
                  setPairError(undefined)
                  setImported(undefined)
                }}
              />
            </label>
            <Button
              type="submit"
              variant="primary"
              aria-disabled={busy || !pairing.code || tooLong}
            >
              {t(busy ? 'pairing.importing' : 'pairing.import')}
            </Button>
            {(tooLong || pairError) && (
              <p id={inputError} className={adminClass('cwim-error')} role="alert">
                {t(tooLong ? 'pairing.tooLong' : `error.${pairError}`)}
              </p>
            )}
          </form>
        </StepItem>
      </StepFlow>
      <p className={adminClass('cwim-pairing-status')} role="status">
        {imported && t('pairing.imported')}
      </p>
      {imported && (
        <section className={adminClass('cwim-pairing-result')} aria-labelledby={`${title}-result`}>
          <h2 id={`${title}-result`} ref={resultHeading} tabIndex={-1}>
            {t('pairing.importedPeer', { name: imported.name })}
          </h2>
          <p className={adminClass('cwim-muted')}>{t('pairing.imported')}</p>
          {imported.actors.length > 0 && (
            <Button variant="primary" onClick={() => onOpenChat(imported)}>
              {t('conversations.openChat')}
            </Button>
          )}
        </section>
      )}
      {!embedded && (
        <details className={adminClass('cwim-pairing-node')}>
          <summary>{t('pairing.thisNode')}</summary>
          <dl className={adminClass('cwim-identity')}>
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
      )}
    </div>
  )

  if (embedded) return <div className={adminClass('admin-surface')}>{content}</div>
  return (
    <section className={adminClass('admin-surface cwim-pairing-page')} aria-labelledby={title}>
      <header className={adminClass('cwim-pairing-heading')}>
        <h1 id={title}>{t('pairing.title')}</h1>
        <p className={adminClass('cwim-muted')}>{t('pairing.description')}</p>
      </header>
      {content}
    </section>
  )
}
