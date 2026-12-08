import { useEffect, useState, type FormEvent } from 'react'
import type { HumanImPeer, ImApi } from './api.js'
import type { Translate } from './index.js'

type Props = { api: ImApi; peers: readonly HumanImPeer[]; t: Translate }
type Status = { url: string | null }

export function RelayPanel({ api, peers, t }: Props) {
  const [selection, setSelection] = useState('')
  const nodeId = peers.some((entry) => entry.nodeId === selection) ? selection : peers[0]?.nodeId
  if (!nodeId) return null
  return (
    <details className="cwim-card cwim-backup">
      <summary>{t('relay.title')}</summary>
      <div className="cwim-compose">
        <p className="cwim-muted">{t('relay.help')}</p>
        <label className="cwim-field">
          {t('chat.peer')}
          <select value={nodeId} onChange={(event) => setSelection(event.currentTarget.value)}>
            {peers.map((peer) => (
              <option value={peer.nodeId} key={peer.nodeId}>
                {peer.name || peer.nodeId}
              </option>
            ))}
          </select>
        </label>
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
    <form className="cwim-compose" onSubmit={(event) => void update(event)}>
      {status && (
        <p role="status">
          <bdi>{status.url ?? t('relay.direct')}</bdi>
        </p>
      )}
      <div className="cwim-grid">
        <label className="cwim-field">
          {t('relay.url')}
          <input
            type="url"
            value={url}
            onChange={(event) => setUrl(event.currentTarget.value)}
            maxLength={1024}
            required
          />
        </label>
        <label className="cwim-field">
          {t('relay.token')}
          <input
            type="password"
            autoComplete="new-password"
            value={token}
            onChange={(event) => setToken(event.currentTarget.value)}
            maxLength={80}
            required
          />
        </label>
      </div>
      <div className="cwim-compose-footer">
        <button
          className="cwim-button cwim-primary"
          type="submit"
          disabled={busy || !url.trim() || !token.trim()}
        >
          {t('relay.save')}
        </button>
        {status?.url && (
          <button
            className="cwim-button"
            type="button"
            disabled={busy}
            onClick={() => void update()}
          >
            {t('relay.remove')}
          </button>
        )}
        {error && (
          <p role="alert" className="cwim-error">
            {t(`relay.${error}`)}
          </p>
        )}
      </div>
    </form>
  )
}
