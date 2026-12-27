import { adminClass } from './classes.js'
import { NoticeBanner, SectionCard, useConfirm } from '../patterns/index.js'
import { Button, Field, Input, SecretInput, Select, useToast } from '../primitives/index.js'
import { useEffect, useState, type FormEvent } from 'react'
import type { HumanImPeer, ImAdminApi, Translate } from './model.js'

type Props = {
  api: ImAdminApi
  peers: readonly HumanImPeer[]
  t: Translate
  /** Controlled peer preselection, set when a peer row asks for relay management. */
  selectedNodeId?: string
  onSelectNodeId?: (nodeId: string) => void
  /** Refresh peers after relay credentials change. */
  onChanged: () => void
}
type Status = { url: string | null }

/** Infrastructure-relay credentials for one peer. */
export function RelayPanel({ api, peers, t, selectedNodeId, onSelectNodeId, onChanged }: Props) {
  const [fallbackNodeId, setFallbackNodeId] = useState<string>()
  const preferred = selectedNodeId ?? fallbackNodeId
  const selectedPeer = peers.find((entry) => entry.nodeId === preferred) ?? peers[0]
  if (!selectedPeer) return null
  const selection = selectedPeer.nodeId
  const relayInvalid = Boolean(selectedPeer.transport?.relayInvalid)
  const relayActive = Boolean(
    selectedPeer.transport?.relayUrl || selectedPeer.transport?.mode === 'relay',
  )
  const badge = relayInvalid
    ? { label: t('relay.statusInvalid'), tone: 'danger' as const }
    : relayActive
      ? { label: t('relay.statusActive'), tone: 'accent' as const }
      : { label: t('relay.statusDirect'), tone: 'neutral' as const }

  return (
    <SectionCard
      className={adminClass('admin-surface cwg-card')}
      title={t('relay.title')}
      description={t('relay.help')}
      badge={badge}
      badgeShape="pill"
    >
      <div className={adminClass('cwim-compose')}>
        <Field label={t('chat.peer')}>
          {(control) => (
            <Select
              {...control}
              value={selection}
              onChange={(nextValue) => {
                if (onSelectNodeId) onSelectNodeId(nextValue)
                else setFallbackNodeId(nextValue)
              }}
              options={peers.map((peer) => ({
                value: peer.nodeId,
                label: peer.name || peer.nodeId,
              }))}
            />
          )}
        </Field>
        <RelayForm
          key={selection}
          api={api}
          nodeId={selection}
          peerName={selectedPeer.name || selectedPeer.nodeId}
          relayInvalid={relayInvalid}
          t={t}
          onChanged={onChanged}
        />
      </div>
    </SectionCard>
  )
}

function RelayForm({
  api,
  nodeId,
  peerName,
  relayInvalid,
  t,
  onChanged,
}: Omit<Props, 'peers'> & { nodeId: string; peerName: string; relayInvalid: boolean }) {
  const notify = useToast()
  const confirm = useConfirm()
  const [scope, setScope] = useState<AbortController>()
  const [status, setStatus] = useState<Status>()
  const [url, setUrl] = useState('')
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    setScope(controller)
    void api
      .invoke<Status>('relay.status', { nodeId }, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return
        setStatus(next)
        setUrl(next.url ?? '')
      })
      .catch(() => {
        if (!controller.signal.aborted && !relayInvalid) setError('unavailable')
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false)
      })
    return () => controller.abort()
  }, [api, nodeId, relayInvalid])

  async function saveRelay(event: FormEvent) {
    event.preventDefault()
    if (!scope || busy) return
    setBusy(true)
    setError('')
    try {
      const next = await api.invoke<Status>(
        'relay.save',
        { nodeId, url: url.trim(), token: token.trim() },
        scope.signal,
      )
      if (scope.signal.aborted) return
      setStatus(next)
      setUrl(next.url ?? '')
      setToken('')
      notify({ message: t('relay.saved') })
      onChanged()
    } catch (failure) {
      if (scope.signal.aborted) return
      const code = failure instanceof Error ? failure.message : ''
      setError(['invalid_relay_url', 'invalid_relay_token'].includes(code) ? code : 'unavailable')
    } finally {
      if (!scope.signal.aborted) setBusy(false)
    }
  }

  async function performRemove() {
    if (!scope) return
    setBusy(true)
    setError('')
    try {
      const next = await api.invoke<Status>('relay.remove', { nodeId }, scope.signal)
      if (scope.signal.aborted) return
      setStatus(next)
      setUrl(next.url ?? '')
      setToken('')
      notify({ message: t('relay.removed') })
      onChanged()
    } catch (failure) {
      if (scope.signal.aborted) return
      const code = failure instanceof Error ? failure.message : ''
      const key = ['invalid_relay_url', 'invalid_relay_token'].includes(code) ? code : 'unavailable'
      setError(key)
      throw new Error(t(`relay.${key}`), { cause: failure })
    } finally {
      if (!scope.signal.aborted) setBusy(false)
    }
  }

  function requestRemove() {
    if (busy) return
    // Corrupt credentials already block outbound delivery; allow one-click reset.
    if (relayInvalid && !status?.url) {
      void performRemove().catch(() => undefined)
      return
    }
    void confirm({
      title: t('relay.removeConfirmTitle', { name: peerName }),
      description: t('relay.removeConfirmDesc'),
      tone: 'danger',
      confirmLabel: t('relay.removeConfirmAction'),
      onConfirm: performRemove,
      formatError: (caught) => (caught instanceof Error ? caught.message : t('relay.unavailable')),
    })
  }

  const showInvalidBanner = relayInvalid && !status
  const urlError = error === 'invalid_relay_url' ? t('relay.invalid_relay_url') : undefined
  const tokenError = error === 'invalid_relay_token' ? t('relay.invalid_relay_token') : undefined
  const formError =
    error && error !== 'invalid_relay_url' && error !== 'invalid_relay_token'
      ? t(`relay.${error}`)
      : undefined

  return (
    <form className={adminClass('cwim-compose')} onSubmit={(event) => void saveRelay(event)}>
      {showInvalidBanner && <NoticeBanner tone="warning">{t('relay.invalidNotice')}</NoticeBanner>}
      {status && (
        <p className={adminClass('cwim-muted')} role="status">
          <bdi>{status.url ?? t('relay.direct')}</bdi>
        </p>
      )}
      <div className={adminClass('cwim-grid')}>
        <Field label={t('relay.url')} required error={urlError}>
          {(control) => (
            <Input
              {...control}
              type="url"
              value={url}
              onChange={(event) => {
                setUrl(event.currentTarget.value)
                if (error === 'invalid_relay_url') setError('')
              }}
              maxLength={1024}
            />
          )}
        </Field>
        <Field label={t('relay.token')} required error={tokenError}>
          {(control) => (
            <SecretInput
              {...control}
              autoComplete="new-password"
              value={token}
              onChange={(event) => {
                setToken(event.currentTarget.value)
                if (error === 'invalid_relay_token') setError('')
              }}
              showLabel={t('relay.tokenShow')}
              hideLabel={t('relay.tokenHide')}
              clearLabel={t('relay.tokenClear')}
              onClear={() => setToken('')}
              maxLength={80}
            />
          )}
        </Field>
      </div>
      {formError && (
        <NoticeBanner tone="danger" role="alert">
          {formError}
        </NoticeBanner>
      )}
      <div className={adminClass('cwim-compose-footer')}>
        <Button variant="primary" type="submit" disabled={busy || !url.trim() || !token.trim()}>
          {t('relay.save')}
        </Button>
        {(status?.url || relayInvalid) && (
          <Button variant="outline" disabled={busy} onClick={requestRemove}>
            {t('relay.remove')}
          </Button>
        )}
      </div>
    </form>
  )
}
