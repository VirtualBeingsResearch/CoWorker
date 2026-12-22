import { adminClass } from './classes.js'
import { SettingsRow } from '../patterns/index.js'
import { Button, Input, Select } from '../primitives/index.js'
import { useEffect, useState, type FormEvent } from 'react'
import type { HumanImPeer, ImAdminApi, Translate } from './model.js'

type Props = { api: ImAdminApi; peers: readonly HumanImPeer[]; t: Translate }
type Status = { url: string | null }

export function RelayPanel({ api, peers, t }: Props) {
  const [selection, setSelection] = useState('')
  const nodeId = peers.some((entry) => entry.nodeId === selection) ? selection : peers[0]?.nodeId
  if (!nodeId) return null
  return (
    <details className={adminClass('admin-surface cwim-card cwim-backup')}>
      <summary>{t('relay.title')}</summary>
      <div className={adminClass('cwim-compose')}>
        <p className={adminClass('cwim-muted')}>{t('relay.help')}</p>
        <SettingsRow className={adminClass('cwim-field')} label={t('chat.peer')}>
          <Select
            value={nodeId}
            onChange={(nextValue) => setSelection(nextValue)}
            options={[
              ...peers.map((peer) => ({ value: peer.nodeId, label: peer.name || peer.nodeId })),
            ]}
          />
        </SettingsRow>
        <RelayForm key={nodeId} api={api} nodeId={nodeId} t={t} />
      </div>
    </details>
  )
}

function RelayForm({ api, nodeId, t }: Omit<Props, 'peers'> & { nodeId: string }) {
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
        if (!controller.signal.aborted) setError('unavailable')
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false)
      })
    return () => controller.abort()
  }, [api, nodeId])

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
    } catch (failure) {
      if (scope.signal.aborted) return
      const code = failure instanceof Error ? failure.message : ''
      setError(['invalid_relay_url', 'invalid_relay_token'].includes(code) ? code : 'unavailable')
    } finally {
      if (!scope.signal.aborted) setBusy(false)
    }
  }
  return (
    <form className={adminClass('cwim-compose')} onSubmit={(event) => void update(event)}>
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
        {status?.url && (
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
