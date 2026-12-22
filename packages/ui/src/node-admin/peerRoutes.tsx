import { adminClass } from './classes.js'
import { SettingsRow } from '../patterns/index.js'
import { Button, Select } from '../primitives/index.js'
import { useEffect, useState, type FormEvent } from 'react'
import type { HumanImIdentity, HumanImPeer, ImAdminApi, Translate } from './model.js'

type Route = { originNodeId: string; targetNodeId: string; nextHopNodeId: string }
const routeErrors = new Set(['invalid_relay_route', 'unknown_peer', 'relay_routes_full'])

export function PeerRoutes({
  api,
  local,
  peers,
  t,
}: {
  api: ImAdminApi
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
    <details className={adminClass('admin-surface cwim-card cwim-backup')}>
      <summary>{t('route.title')}</summary>
      <p className={adminClass('cwim-muted')}>{t('route.help')}</p>
      <ul className={adminClass('cwim-files')}>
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
            <Button disabled={busy} onClick={() => void save({ ...route, nextHopNodeId: null })}>
              {t('route.remove')}
            </Button>
          </li>
        ))}
      </ul>
      <form className={adminClass('cwim-compose')} onSubmit={submit}>
        <div className={adminClass('cwim-grid')}>
          <SettingsRow className={adminClass('cwim-field')} label={t('route.origin')}>
            <Select
              value={origin}
              onChange={(nextValue) => {
                setOrigin(nextValue)
                setTarget('')
                setNextHop('')
              }}
              options={[
                { value: local.nodeId, label: t('route.local') },
                ...peers.map(({ nodeId }) => ({ value: nodeId, label: label(nodeId) })),
              ]}
            />
          </SettingsRow>
          <SettingsRow className={adminClass('cwim-field')} label={t('route.target')}>
            <Select
              value={target}
              required
              onChange={(nextValue) => {
                setTarget(nextValue)
                setNextHop('')
              }}
              options={[
                { value: '', label: t('route.select') },
                ...destinations.map(({ nodeId }) => ({ value: nodeId, label: label(nodeId) })),
              ]}
            />
          </SettingsRow>
          <SettingsRow className={adminClass('cwim-field')} label={t('route.next')}>
            <Select
              value={nextHop}
              required
              onChange={(nextValue) => setNextHop(nextValue)}
              options={[
                { value: '', label: t('route.select') },
                ...hops.map(({ nodeId }) => ({ value: nodeId, label: label(nodeId) })),
              ]}
            />
          </SettingsRow>
        </div>
        <div className={adminClass('cwim-compose-footer')}>
          <Button type="submit" variant="primary" disabled={busy || !target || !nextHop}>
            {t('route.save')}
          </Button>
          {error && (
            <p role="alert" className={adminClass('cwim-error')}>
              {t(`route.${error}`)}
            </p>
          )}
        </div>
      </form>
    </details>
  )
}
