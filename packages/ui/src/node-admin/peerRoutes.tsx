import { adminClass } from './classes.js'
import { NoticeBanner, SectionCard, useConfirm } from '../patterns/index.js'
import { Button, EmptyState, Field, Select, Tag, useToast } from '../primitives/index.js'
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
  const confirm = useConfirm()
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
  const isDisabledPeer = (id: string) =>
    id !== local.nodeId && peers.find(({ nodeId }) => nodeId === id)?.enabled === false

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

  async function save(
    route: Omit<Route, 'nextHopNodeId'> & { nextHopNodeId: string | null },
    options: { rethrow?: boolean } = {},
  ) {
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
        const key = routeErrors.has(code) ? code : 'unavailable'
        setError(key)
        if (options.rethrow) throw new Error(t(`route.${key}`), { cause: failure })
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

  function requestRemove(route: Route) {
    if (busy) return
    void confirm({
      title: t('route.removeConfirmTitle'),
      description: t('route.removeConfirmDesc', {
        origin: label(route.originNodeId),
        target: label(route.targetNodeId),
        nextHop: label(route.nextHopNodeId),
      }),
      tone: 'danger',
      confirmLabel: t('route.remove'),
      onConfirm: () => save({ ...route, nextHopNodeId: null }, { rethrow: true }),
      formatError: (caught) => (caught instanceof Error ? caught.message : t('route.unavailable')),
    })
  }

  if (peers.length === 0 && routes.length === 0) {
    if (busy) return null
    return (
      <SectionCard
        className={adminClass('admin-surface cwg-card')}
        title={t('route.title')}
        description={t('route.help')}
      >
        <EmptyState
          message={t('route.empty')}
          action={
            <Button variant="primary" size="sm" onClick={onNavigateToPairing}>
              {t('route.goPairing')}
            </Button>
          }
        />
        {error && (
          <NoticeBanner tone="danger" role="alert">
            {t(`route.${error}`)}
          </NoticeBanner>
        )}
      </SectionCard>
    )
  }

  return (
    <SectionCard
      className={adminClass('admin-surface cwg-card')}
      title={t('route.title')}
      description={t('route.help')}
      badge={
        routes.length > 0
          ? { label: t('route.count', { count: routes.length }), tone: 'accent' }
          : undefined
      }
      badgeShape="pill"
    >
      {routes.length > 0 ? (
        <ul className={adminClass('cwim-routes')}>
          {routes.map((route) => {
            const hasDisabled =
              isDisabledPeer(route.originNodeId) ||
              isDisabledPeer(route.nextHopNodeId) ||
              isDisabledPeer(route.targetNodeId)
            return (
              <li
                key={JSON.stringify([route.originNodeId, route.targetNodeId])}
                className={adminClass('cwim-route-row')}
              >
                <span className={adminClass('cwim-route-path')}>
                  <bdi>{label(route.originNodeId)}</bdi>
                  <span className={adminClass('cwim-muted')} aria-hidden="true">
                    →
                  </span>
                  <bdi>{label(route.nextHopNodeId)}</bdi>
                  {route.nextHopNodeId !== route.targetNodeId && (
                    <>
                      <span className={adminClass('cwim-muted')} aria-hidden="true">
                        →
                      </span>
                      <bdi>{label(route.targetNodeId)}</bdi>
                    </>
                  )}
                  {hasDisabled && <Tag tone="warning">{t('peers.disabled')}</Tag>}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => requestRemove(route)}
                >
                  {t('route.remove')}
                </Button>
              </li>
            )
          })}
        </ul>
      ) : (
        <p className={adminClass('cwim-muted')}>
          {t(activePeers.length < 2 ? 'route.needPeers' : 'route.emptyRoutes')}
        </p>
      )}
      {activePeers.length < 2 && routes.length > 0 && (
        <p className={adminClass('cwim-muted')}>{t('route.needPeers')}</p>
      )}
      {/* Gate on stable peer counts, never on the transient selection: with a local
          origin the next hop must differ from the target, so picking a target when
          only one peer is paired would otherwise unmount the whole form mid-edit. */}
      {destinations.length > 0 && activePeers.length > 1 && (
        <form className={adminClass('cwim-compose')} onSubmit={submit}>
          <div className={adminClass('cwim-grid')}>
            <Field label={t('route.origin')}>
              {(control) => (
                <Select
                  {...control}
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
              )}
            </Field>
            <Field label={t('route.target')} required>
              {(control) => (
                <Select
                  {...control}
                  value={selectedTarget}
                  onChange={(nextValue) => {
                    setTarget(nextValue)
                    setNextHop('')
                  }}
                  options={[
                    { value: '', label: t('route.select') },
                    ...destinations.map(({ nodeId }) => ({ value: nodeId, label: label(nodeId) })),
                  ]}
                />
              )}
            </Field>
            <Field label={t('route.next')} required>
              {(control) => (
                <Select
                  {...control}
                  value={selectedNextHop}
                  onChange={(nextValue) => setNextHop(nextValue)}
                  options={[
                    { value: '', label: t('route.select') },
                    ...hops.map(({ nodeId }) => ({ value: nodeId, label: label(nodeId) })),
                  ]}
                />
              )}
            </Field>
          </div>
          {error && (
            <NoticeBanner tone="danger" role="alert">
              {t(`route.${error}`)}
            </NoticeBanner>
          )}
          <div className={adminClass('cwim-compose-footer')}>
            <Button
              type="submit"
              variant="primary"
              disabled={busy || !selectedTarget || !selectedNextHop}
            >
              {t('route.save')}
            </Button>
          </div>
        </form>
      )}
    </SectionCard>
  )
}
