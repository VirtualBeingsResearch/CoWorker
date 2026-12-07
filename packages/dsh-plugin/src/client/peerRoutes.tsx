import { useEffect, useState, type FormEvent } from 'react'
import type { HumanImIdentity, HumanImPeer, ImApi } from './api.js'
import type { Translate } from './index.js'

type Route = { originNodeId: string; targetNodeId: string; nextHopNodeId: string }
const routeErrors = new Set(['invalid_relay_route', 'unknown_peer', 'relay_routes_full'])

export function PeerRoutes({
  api,
  local,
  peers,
  t,
}: {
  api: ImApi
  local: HumanImIdentity
  peers: readonly HumanImPeer[]
  t: Translate
}) {
  const [scope, setScope] = useState<AbortController>()
  const [routes, setRoutes] = useState<Route[]>([])
  const [origin, setOrigin] = useState(local.nodeId)
  const [target, setTarget] = useState('')
  const [nextHop, setNextHop] = useState('')
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const destinations = peers.filter(({ nodeId }) => nodeId !== origin)
  const hops = peers.filter(
    ({ nodeId }) => nodeId !== origin && (origin !== local.nodeId || nodeId !== target),
  )
  const label = (id: string) =>
    id === local.nodeId ? t('route.local') : peers.find(({ nodeId }) => nodeId === id)?.name || id
  useEffect(() => {
    const controller = new AbortController()
    setScope(controller)
    void api
      .invoke<Route[]>('relayRoutes.list', {}, controller.signal)
      .then((items) => {
        if (!controller.signal.aborted) setRoutes(items)
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('unavailable')
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false)
      })
    return () => controller.abort()
  }, [api])

  async function save(route: Omit<Route, 'nextHopNodeId'> & { nextHopNodeId: string | null }) {
    if (!scope || busy) return
    setBusy(true)
    setError('')
    try {
      const items = await api.invoke<Route[]>('relayRoutes.set', route, scope.signal)
      if (!scope.signal.aborted) setRoutes(items)
    } catch (failure) {
      if (!scope.signal.aborted) {
        const code = failure instanceof Error ? failure.message : ''
        setError(routeErrors.has(code) ? code : 'unavailable')
      }
    } finally {
      if (!scope.signal.aborted) setBusy(false)
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    void save({ originNodeId: origin, targetNodeId: target, nextHopNodeId: nextHop })
  }

  if (peers.length < 2 && routes.length === 0) return null
  return (
    <details className="cwim-card cwim-backup">
      <summary>{t('route.title')}</summary>
      <p className="cwim-muted">{t('route.help')}</p>
      <ul className="cwim-files">
        {routes.map((route) => (
          <li key={JSON.stringify([route.originNodeId, route.targetNodeId])}>
            <span>
              <bdi>{label(route.originNodeId)}</bdi> → <bdi>{label(route.nextHopNodeId)}</bdi>
              {route.nextHopNodeId !== route.targetNodeId && (
                <>
                  {' '}
                  → <bdi>{label(route.targetNodeId)}</bdi>
                </>
              )}
            </span>
            <button
              type="button"
              className="cwim-button"
              disabled={busy}
              onClick={() => void save({ ...route, nextHopNodeId: null })}
            >
              {t('route.remove')}
            </button>
          </li>
        ))}
      </ul>
      <form className="cwim-compose" onSubmit={submit}>
        <div className="cwim-grid">
          <label className="cwim-field">
            {t('route.origin')}
            <select
              value={origin}
              onChange={(event) => {
                setOrigin(event.currentTarget.value)
                setTarget('')
                setNextHop('')
              }}
            >
              <option value={local.nodeId}>{t('route.local')}</option>
              {peers.map(({ nodeId }) => (
                <option key={nodeId} value={nodeId}>
                  {label(nodeId)}
                </option>
              ))}
            </select>
          </label>
          <label className="cwim-field">
            {t('route.target')}
            <select
              value={target}
              required
              onChange={(event) => {
                setTarget(event.currentTarget.value)
                setNextHop('')
              }}
            >
              <option value="">{t('route.select')}</option>
              {destinations.map(({ nodeId }) => (
                <option key={nodeId} value={nodeId}>
                  {label(nodeId)}
                </option>
              ))}
            </select>
          </label>
          <label className="cwim-field">
            {t('route.next')}
            <select
              value={nextHop}
              required
              onChange={(event) => setNextHop(event.currentTarget.value)}
            >
              <option value="">{t('route.select')}</option>
              {hops.map(({ nodeId }) => (
                <option key={nodeId} value={nodeId}>
                  {label(nodeId)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="cwim-compose-footer">
          <button
            type="submit"
            className="cwim-button cwim-primary"
            disabled={busy || !target || !nextHop}
          >
            {t('route.save')}
          </button>
          {error && (
            <p role="alert" className="cwim-error">
              {t(`route.${error}`)}
            </p>
          )}
        </div>
      </form>
    </details>
  )
}
