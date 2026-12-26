import { adminClass } from './classes.js'
import { SettingsRow } from '../patterns/index.js'
import { Button, EmptyState, Select, useToast } from '../primitives/index.js'
import { useEffect, useState, type FormEvent } from 'react'
import type { HumanImIdentity, HumanImPeer, ImAdminApi, Translate } from './model.js'

type Route = { originNodeId: string; targetNodeId: string; nextHopNodeId: string }
const routeErrors = new Set([
  'invalid_relay_route',
  'unknown_peer',
  'relay_routes_full',
  'peer_disabled',
])

/** Explicit multi-hop forwarding routes. Candidates exclude disabled peers, and
    an empty relay section points the user back at pairing. */
export function PeerRoutes({
  api,
  local,
  peers,
  t,
  onChanged,
  onNavigateToPairing,
}: {
  api: ImAdminApi
  local: HumanImIdentity
  peers: readonly HumanImPeer[]
  t: Translate
  onChanged: () => void
  onNavigateToPairing: () => void
}) {
  const notify = useToast()
  const [scope, setScope] = useState<AbortController>()
  const [routes, setRoutes] = useState<Route[]>([])
  const [origin, setOrigin] = useState(local.nodeId)
  const [target, setTarget] = useState('')
  const [nextHop, setNextHop] = useState('')
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const activePeers = peers.filter(({ enabled }) => enabled !== false)
  const selectedOrigin =
    origin === local.nodeId || activePeers.some(({ nodeId }) => nodeId === origin)
      ? origin
      : local.nodeId
  const destinations = activePeers.filter(({ nodeId }) => nodeId !== selectedOrigin)
  const selectedTarget = destinations.some(({ nodeId }) => nodeId === target) ? target : ''
  const hops = activePeers.filter(
    ({ nodeId }) =>
      nodeId !== selectedOrigin && (selectedOrigin !== local.nodeId || nodeId !== selectedTarget),
  )
  const selectedNextHop = hops.some(({ nodeId }) => nodeId === nextHop) ? nextHop : ''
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
      if (scope.signal.aborted) return
      setRoutes(items)
      notify({ message: t(route.nextHopNodeId === null ? 'route.removed' : 'route.saved') })
      onChanged()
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
    void save({
      originNodeId: selectedOrigin,
      targetNodeId: selectedTarget,
      nextHopNodeId: selectedNextHop,
    })
  }

  if (peers.length === 0 && routes.length === 0) {
    if (busy) return null
    return (
      <section
        className={adminClass('admin-surface cwim-card cwim-backup')}
        aria-label={t('route.title')}
      >
        <div className={adminClass('cwim-compose')}>
          <h2>{t('route.title')}</h2>
          <EmptyState
            message={t('route.empty')}
            action={<Button onClick={onNavigateToPairing}>{t('route.goPairing')}</Button>}
          />
          {error && (
            <p role="alert" className={adminClass('cwim-error')}>
              {t(`route.${error}`)}
            </p>
          )}
        </div>
      </section>
    )
  }
  return (
    <details className={adminClass('admin-surface cwim-card cwim-backup')}>
      <summary>{t('route.title')}</summary>
      <p className={adminClass('cwim-muted')}>{t('route.help')}</p>
      {activePeers.length < 2 && <p className={adminClass('cwim-muted')}>{t('route.needPeers')}</p>}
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
      {/* Gate on stable peer counts, never on the transient selection: with a local
          origin the next hop must differ from the target, so picking a target when
          only one peer is paired would otherwise unmount the whole form mid-edit. */}
      {destinations.length > 0 && activePeers.length > 1 && (
        <form className={adminClass('cwim-compose')} onSubmit={submit}>
          <div className={adminClass('cwim-grid')}>
            <SettingsRow className={adminClass('cwim-field')} label={t('route.origin')}>
              <Select
                value={selectedOrigin}
                onChange={(nextValue) => {
                  setOrigin(nextValue)
                  setTarget('')
                  setNextHop('')
                }}
                options={[
                  { value: local.nodeId, label: t('route.local') },
                  ...activePeers.map(({ nodeId }) => ({ value: nodeId, label: label(nodeId) })),
                ]}
              />
            </SettingsRow>
            <SettingsRow className={adminClass('cwim-field')} label={t('route.target')}>
              <Select
                value={selectedTarget}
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
                value={selectedNextHop}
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
            <Button
              type="submit"
              variant="primary"
              disabled={busy || !selectedTarget || !selectedNextHop}
            >
              {t('route.save')}
            </Button>
            {error && (
              <p role="alert" className={adminClass('cwim-error')}>
                {t(`route.${error}`)}
              </p>
            )}
          </div>
        </form>
      )}
    </details>
  )
}
