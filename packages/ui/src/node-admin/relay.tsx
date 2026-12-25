import { adminClass } from './classes.js'
import { NoticeBanner, SettingsRow } from '../patterns/index.js'
import { Button, Input, Select, useToast } from '../primitives/index.js'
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

/** Infrastructure-relay credentials for one peer. Expanded by default because
    it is the first panel of the relay section. */
export function RelayPanel({ api, peers, t, selectedNodeId, onSelectNodeId, onChanged }: Props) {
  const [fallbackNodeId, setFallbackNodeId] = useState<string>()
  const preferred = selectedNodeId ?? fallbackNodeId
  const selectedPeer = peers.find((entry) => entry.nodeId === preferred) ?? peers[0]
  if (!selectedPeer) return null
  const selection = selectedPeer.nodeId
  return (
    <details className={adminClass('admin-surface cwim-card cwim-backup')} open>
      <summary>{t('relay.title')}</summary>
      <div className={adminClass('cwim-compose')}>
        <p className={adminClass('cwim-muted')}>{t('relay.help')}</p>
        <SettingsRow className={adminClass('cwim-field')} label={t('chat.peer')}>
          <Select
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
        </SettingsRow>
        <RelayForm
          key={selection}
          api={api}
          nodeId={selection}
          relayInvalid={Boolean(selectedPeer.transport?.relayInvalid)}
          t={t}
          onChanged={onChanged}
        />
      </div>
    </details>
  )
}

function RelayForm({
  api,
  nodeId,
  relayInvalid,
  t,
  onChanged,
}: Omit<Props, 'peers'> & { nodeId: string; relayInvalid: boolean }) {
  const notify = useToast()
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

  async function update(event?: FormEvent) {
    event?.preventDefault()
    if (!scope || busy) return
    setBusy(true)
    setError('')
    try {
      const next = event
        ? await api.invoke<Status>(
            'relay.save',
            { nodeId, url: url.trim(), token: token.trim() },
            scope.signal,
          )
        : await api.invoke<Status>('relay.remove', { nodeId }, scope.signal)
      if (scope.signal.aborted) return
      setStatus(next)
      setUrl(next.url ?? '')
      setToken('')
      notify({ message: t(event ? 'relay.saved' : 'relay.removed') })
      onChanged()
    } catch (failure) {
      if (scope.signal.aborted) return
      const code = failure instanceof Error ? failure.message : ''
      setError(['invalid_relay_url', 'invalid_relay_token'].includes(code) ? code : 'unavailable')
    } finally {
      if (!scope.signal.aborted) setBusy(false)
    }
  }
  const showInvalidBanner = relayInvalid && !status
  return (
    <form className={adminClass('cwim-compose')} onSubmit={(event) => void update(event)}>
      {showInvalidBanner && <NoticeBanner tone="warning">{t('relay.invalidNotice')}</NoticeBanner>}
      {status && (
        <p role="status">
          <bdi>{status.url ?? t('relay.direct')}</bdi>
        </p>
      )}
      <div className={adminClass('cwim-grid')}>
        <SettingsRow className={adminClass('cwim-field')} label={t('relay.url')}>
          <Input
            type="url"
            value={url}
            onChange={(event) => setUrl(event.currentTarget.value)}
            maxLength={1024}
            required
          />
        </SettingsRow>
        <SettingsRow className={adminClass('cwim-field')} label={t('relay.token')}>
          <Input
            type="password"
            autoComplete="new-password"
            value={token}
            onChange={(event) => setToken(event.currentTarget.value)}
            maxLength={80}
            required
          />
        </SettingsRow>
      </div>
      <div className={adminClass('cwim-compose-footer')}>
        <Button variant="primary" type="submit" disabled={busy || !url.trim() || !token.trim()}>
          {t('relay.save')}
        </Button>
        {(status?.url || relayInvalid) && (
          <Button disabled={busy} onClick={() => void update()}>
            {t('relay.remove')}
          </Button>
        )}
        {error && (
          <p role="alert" className={adminClass('cwim-error')}>
            {t(`relay.${error}`)}
          </p>
        )}
      </div>
    </form>
  )
}
