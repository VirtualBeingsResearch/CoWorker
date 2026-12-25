import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Avatar,
  Button,
  Checkbox,
  EmptyState,
  IconButton,
  Input,
  SearchField,
  StateDot,
  Switch,
  Tag,
  Textarea,
  useToast,
} from '../primitives/index.js'
import { ConfirmDialog, NoticeBanner } from '../patterns/index.js'
import { ChevronDown, Copy, Pencil, Plus, Retry, Search } from '../icons/index.js'
import { adminClass } from './classes.js'
import css from './connectedPeers.module.css'
import type {
  ErrorCode,
  HumanImIdentity,
  HumanImPeer,
  ImAdminApi,
  PeerHealthStatus,
  PeerProbeResult,
  Translate,
} from './model.js'
import {
  PEER_DISPLAY_NAME_MAX,
  errorCode,
  isPeerProbeResult,
  pairingInput,
  peerDisplayName,
  useOwnedSignal,
} from './model.js'

function probeToastMessage(result: PeerProbeResult, peer: HumanImPeer, t: Translate): string {
  if (result.ok) {
    return t(result.viaHop ? 'peers.probe.toastOnlineViaHop' : 'peers.probe.toastOnline', {
      name: peer.name,
    })
  }
  if (result.status === 'disabled') return t('peers.probe.disabled')
  if (result.error === 'unauthorized')
    return t('peers.probe.toastUnauthorized', { name: peer.name })
  if (result.error === 'unreachable') return t('peers.probe.toastUnreachable', { name: peer.name })
  if (result.error === 'relay_error') return t('peers.probe.toastRelayError', { name: peer.name })
  if (result.error === 'rejected') return t('peers.probe.toastRejected', { name: peer.name })
  return t('peers.probe.unknown')
}

const FILTERS = ['all', 'online', 'attention', 'disabled'] as const
type PeerFilter = (typeof FILTERS)[number]

const filterTones: Record<PeerFilter, string> = {
  all: 'accent',
  online: 'neutral',
  attention: 'warning',
  disabled: 'muted',
}

/** A single in-flight write, shared by every row control so actions never overlap. */
type Operation = { nodeId: string; kind: 'enable' } | undefined
type FieldError = { field: 'name' | 'endpoint' | 'pairing'; code: ErrorCode }

function peerState(peer: HumanImPeer): PeerHealthStatus {
  if (peer.enabled === false) return 'disabled'
  const status = peer.health?.status
  return status === 'online' || status === 'degraded' ? status : 'unknown'
}

function matchesFilter(peer: HumanImPeer, filter: PeerFilter): boolean {
  const state = peerState(peer)
  if (filter === 'all') return true
  if (filter === 'online') return state === 'online'
  if (filter === 'attention') return state === 'degraded'
  return state === 'disabled'
}

function matchesQuery(peer: HumanImPeer, needle: string): boolean {
  if (!needle) return true
  return [
    peer.name,
    peer.customName,
    peer.originalName,
    peer.nodeId,
    peer.endpoint,
    peer.actors.join(' '),
    peer.transport?.relayUrl ?? '',
  ].some((value) => value?.toLocaleLowerCase().includes(needle))
}

function relativeTime(value: string | undefined, t: Translate): string | undefined {
  if (!value) return undefined
  const at = Date.parse(value)
  if (!Number.isFinite(at)) return undefined
  const minutes = Math.floor(Math.max(0, Date.now() - at) / 60_000)
  if (minutes < 1) return t('peers.time.justNow')
  if (minutes < 60) return t('peers.time.minutes', { count: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('peers.time.hours', { count: hours })
  return t('peers.time.days', { count: Math.floor(hours / 24) })
}

function healthPill(peer: HumanImPeer, t: Translate) {
  const state = peerState(peer)
  if (state === 'disabled') {
    return (
      <span className={css.healthPlain} data-tone="muted">
        {t('peers.health.disabled')}
      </span>
    )
  }
  if (peer.pairingState === 'pending_outbound') {
    return (
      <span className={css.health} data-tone="warning">
        <StateDot tone="warning" />
        {t('peers.health.pendingApproval')}
      </span>
    )
  }
  const tone = state === 'online' ? 'success' : state === 'degraded' ? 'danger' : 'warning'
  return (
    <span className={css.health} data-tone={tone}>
      <StateDot tone={tone} />
      {t(
        state === 'online'
          ? 'peers.health.online'
          : state === 'degraded'
            ? 'peers.health.degradedPlain'
            : 'peers.health.unknown',
      )}
    </span>
  )
}

function lastErrorText(peer: HumanImPeer, t: Translate): string | undefined {
  const code = peer.health?.lastError
  return code ? t(`peers.error.${code}`) : undefined
}

function transportVia(
  peer: HumanImPeer,
  peers: readonly HumanImPeer[],
  local: HumanImIdentity,
  t: Translate,
) {
  const hop = peer.transport?.nextHopNodeId
  if (!hop) return undefined
  if (hop === local.nodeId) return t('route.local')
  return peers.find((entry) => entry.nodeId === hop)?.name ?? hop
}

function transportModeTag(peer: HumanImPeer) {
  const mode: 'direct' | 'relay' | 'multi_hop' = peer.transport?.mode ?? 'direct'
  const tone: 'accent' | 'neutral' = mode === 'relay' ? 'accent' : 'neutral'
  return { mode, tone }
}

function transportStatus(peer: HumanImPeer, t: Translate): string | undefined {
  if (peer.enabled === false) return t('peers.transport.disabled')
  if (peer.pairingState === 'pending_outbound') return t('peers.transport.pendingApproval')
  const error = lastErrorText(peer, t)
  if (error) {
    const at = relativeTime(peer.health?.lastErrorAt, t)
    return at ? `${error} · ${at}` : error
  }
  const verified = relativeTime(peer.health?.lastVerifiedAt, t)
  if (verified) return t('peers.verifiedAt', { time: verified })
  const paired = relativeTime(peer.pairedAt, t)
  return [
    paired ? t('peers.detail.paired', { time: paired }) : undefined,
    t('peers.health.unknown'),
  ]
    .filter(Boolean)
    .join(' · ')
}

function transportSummary(peer: HumanImPeer, t: Translate): string {
  const url = peer.transport?.relayUrl ?? peer.endpoint
  return [
    url,
    peer.transport?.relayInvalid ? t('peers.transport.relayInvalid') : undefined,
    transportStatus(peer, t),
  ]
    .filter(Boolean)
    .join(' · ')
}

function capabilityTags(peer: HumanImPeer, t: Translate) {
  const tags: { key: string; label: string; tone: 'accent' | 'neutral' | 'muted' }[] = []
  if (peer.capabilities?.host || peer.canHost) {
    tags.push({ key: 'host', label: t('peers.capability.host'), tone: 'accent' })
  }
  if (peer.capabilities?.relay) {
    tags.push({ key: 'relay', label: t('peers.capability.relay'), tone: 'neutral' })
  }
  if (peer.roomDm) {
    tags.push({ key: 'roomDm', label: t('peers.capability.roomDm'), tone: 'muted' })
  }
  if (!tags.length) return null
  return (
    <span className={css.capabilities} role="group" aria-label={t('peers.capabilities')}>
      {tags.map(({ key, label, tone }) => (
        <Tag key={key} tone={tone}>
          {label}
        </Tag>
      ))}
    </span>
  )
}

function unbindImpact(peer: HumanImPeer, purgeDmHistory: boolean, t: Translate): string[] {
  const items: string[] = []
  const routes = peer.transport?.relatedRouteCount ?? 0
  if (routes > 0) items.push(t('peers.unbind.routes', { count: routes }))
  if (peer.transport?.relayUrl) items.push(t('peers.unbind.relay'))
  else if (peer.transport?.relayInvalid) items.push(t('peers.unbind.relayInvalid'))
  const rooms = peer.outbox?.roomPending ?? 0
  if (rooms > 0) items.push(t('peers.unbind.rooms', { count: rooms }))
  const relayQueued = peer.outbox?.relayQueued ?? 0
  if (relayQueued > 0) items.push(t('peers.unbind.relayQueued', { count: relayQueued }))
  const failed = peer.outbox?.dmFailed ?? 0
  if (purgeDmHistory && failed > 0) items.push(t('peers.unbind.dmFailed', { count: failed }))
  const queued = peer.outbox?.dmQueued ?? 0
  if (queued > 0) items.push(t('peers.unbind.pendingDm', { count: queued }))
  if (!items.length) items.push(t('peers.unbind.none'))
  return items
}

function shortKey(value: string | undefined): string | undefined {
  if (!value) return undefined
  return value.length <= 24 ? value : `${value.slice(0, 8)}…${value.slice(-8)}`
}

/** The connected-peer manager: search, status filters, per-peer row actions,
    the inline detail editor, the unbind confirmation, and the collapsible
    pairing area supplied by the host. */
export function ConnectedPeersPanel({
  api,
  local,
  peers,
  t,
  onChanged,
  onOpenChat,
  onOpenRelay,
  onPeerRemoved,
  pairingOpen,
  onPairingOpenChange,
  pairing,
}: {
  api: ImAdminApi
  local: HumanImIdentity
  peers: readonly HumanImPeer[]
  t: Translate
  onChanged: () => void
  onOpenChat: (peer: HumanImPeer, actor: string) => void
  onOpenRelay: (nodeId: string) => void
  onPeerRemoved: (nodeId: string, actors: readonly string[]) => void
  pairingOpen: boolean
  onPairingOpenChange: (open: boolean) => void
  pairing: ReactNode
}) {
  const title = useId()
  const pairingTitle = useId()
  const pairingBodyId = useId()
  const pairingArea = useRef<HTMLDivElement>(null)
  const nameInputs = useRef(new Map<string, HTMLInputElement>())
  const copyingId = useRef(false)
  const scope = useOwnedSignal()
  const notify = useToast()
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<PeerFilter>('all')
  const [expanded, setExpanded] = useState<string>()
  const [pendingNameFocus, setPendingNameFocus] = useState<string>()
  const [operation, setOperation] = useState<Operation>()
  const [probingNodeIds, setProbingNodeIds] = useState<ReadonlySet<string>>(() => new Set())
  const [rowError, setRowError] = useState<{ nodeId: string; code: ErrorCode }>()
  const [unbind, setUnbind] = useState<HumanImPeer>()
  const [purgeDmHistory, setPurgeDmHistory] = useState(false)
  const [unbindBusy, setUnbindBusy] = useState(false)
  const [unbindError, setUnbindError] = useState<ErrorCode>()
  const [pairingFocusPending, setPairingFocusPending] = useState(false)

  const counts = useMemo(
    () => ({
      all: peers.length,
      online: peers.filter((peer) => matchesFilter(peer, 'online')).length,
      attention: peers.filter((peer) => matchesFilter(peer, 'attention')).length,
      disabled: peers.filter((peer) => matchesFilter(peer, 'disabled')).length,
    }),
    [peers],
  )
  const needle = query.trim().toLocaleLowerCase()
  const visible = useMemo(
    () => peers.filter((peer) => matchesFilter(peer, filter) && matchesQuery(peer, needle)),
    [peers, filter, needle],
  )

  useEffect(() => {
    if (!pendingNameFocus || expanded !== pendingNameFocus) return
    setPendingNameFocus(undefined)
    const input = nameInputs.current.get(pendingNameFocus)
    input?.focus()
    input?.select()
  }, [pendingNameFocus, expanded])

  useEffect(() => {
    if (!pairingFocusPending || !pairingOpen) return
    setPairingFocusPending(false)
    pairingArea.current?.querySelector<HTMLElement>('[data-pairing-import]')?.focus()
  }, [pairingFocusPending, pairingOpen])

  useEffect(() => {
    if (unbind && !peers.some((peer) => peer.nodeId === unbind.nodeId)) {
      setUnbind(undefined)
      setPurgeDmHistory(false)
      setUnbindError(undefined)
    }
  }, [peers, unbind])

  useEffect(() => {
    if (expanded && !peers.some((peer) => peer.nodeId === expanded)) setExpanded(undefined)
  }, [peers, expanded])

  function registerNameInput(nodeId: string, element: HTMLInputElement | null) {
    if (element) nameInputs.current.set(nodeId, element)
    else nameInputs.current.delete(nodeId)
  }

  function focusName(peer: HumanImPeer) {
    if (expanded === peer.nodeId) {
      const input = nameInputs.current.get(peer.nodeId)
      input?.focus()
      input?.select()
      return
    }
    setExpanded(peer.nodeId)
    setPendingNameFocus(peer.nodeId)
  }

  function toggleDetails(peer: HumanImPeer) {
    setExpanded((current) => (current === peer.nodeId ? undefined : peer.nodeId))
  }

  function openPairing() {
    onPairingOpenChange(true)
    if (!pairingOpen) {
      setPairingFocusPending(true)
      return
    }
    pairingArea.current?.querySelector<HTMLElement>('[data-pairing-import]')?.focus()
  }

  async function probePeer(peer: HumanImPeer) {
    const signal = scope.current?.signal
    if (!signal || peer.enabled === false || probingNodeIds.has(peer.nodeId)) return
    setProbingNodeIds((current) => new Set(current).add(peer.nodeId))
    setRowError(undefined)
    try {
      const raw = await api.invoke<unknown>('probePeer', { nodeId: peer.nodeId }, signal)
      if (signal.aborted) return
      if (isPeerProbeResult(raw)) {
        notify({ message: probeToastMessage(raw, peer, t) })
        onChanged()
      }
    } catch (failure) {
      if (!signal.aborted) setRowError({ nodeId: peer.nodeId, code: errorCode(failure) })
    } finally {
      if (!signal.aborted) {
        setProbingNodeIds((current) => {
          if (!current.has(peer.nodeId)) return current
          const next = new Set(current)
          next.delete(peer.nodeId)
          return next
        })
      }
    }
  }

  async function copyNodeId(peer: HumanImPeer) {
    if (copyingId.current) return
    copyingId.current = true
    try {
      await navigator.clipboard.writeText(peer.nodeId)
      notify({ message: t('peers.copiedId') })
    } catch {
      notify({ message: t('governance.copyFailed') })
    } finally {
      copyingId.current = false
    }
  }

  async function setEnabled(peer: HumanImPeer, enabled: boolean) {
    const signal = scope.current?.signal
    if (!signal || operation) return
    setOperation({ nodeId: peer.nodeId, kind: 'enable' })
    setRowError(undefined)
    try {
      await api.invoke<HumanImPeer>('updatePeer', { nodeId: peer.nodeId, enabled }, signal)
      if (signal.aborted) return
      notify({ message: t(enabled ? 'peers.enabled' : 'peers.disabled') })
      onChanged()
    } catch (failure) {
      if (!signal.aborted) setRowError({ nodeId: peer.nodeId, code: errorCode(failure) })
    } finally {
      if (!signal.aborted) setOperation(undefined)
    }
  }

  function openUnbind(peer: HumanImPeer) {
    setUnbind(peer)
    setPurgeDmHistory(false)
    setUnbindError(undefined)
  }

  async function confirmUnbind() {
    const target = unbind
    const signal = scope.current?.signal
    if (!target || !signal || unbindBusy) return
    setUnbindBusy(true)
    setUnbindError(undefined)
    try {
      await api.invoke('removePeer', { nodeId: target.nodeId, purgeDmHistory }, signal)
      if (signal.aborted) return
      onPeerRemoved(target.nodeId, target.actors)
      onChanged()
      notify({ message: t('peers.unbind.done', { name: target.name }) })
      setUnbind(undefined)
      setPurgeDmHistory(false)
    } catch (failure) {
      if (!signal.aborted) setUnbindError(errorCode(failure))
    } finally {
      if (!signal.aborted) setUnbindBusy(false)
    }
  }

  const busy = Boolean(operation)

  return (
    <>
      <section className={adminClass('cwg-card')} aria-labelledby={title}>
        <div className={css.panel}>
          <div className={css.head}>
            <div className={css.heading}>
              <h2 id={title} className={css.title}>
                {t('peers.title')}
                <Tag tone="accent">{t('peers.count', { count: peers.length })}</Tag>
              </h2>
              <p className={css.description}>{t('peers.description')}</p>
            </div>
            <div className={css.toolbar}>
              <SearchField
                className={css.searchInput}
                decoration={{
                  className: css.search ?? '',
                  icon: <Search size={14} className={css.searchIcon} />,
                }}
                autoComplete="off"
                aria-label={t('peers.search')}
                placeholder={t('peers.search')}
                value={query}
                onChange={setQuery}
              />
              <div className={css.filters} role="group" aria-label={t('peers.filter.label')}>
                {FILTERS.map((key) => (
                  <button
                    key={key}
                    type="button"
                    className={css.chip}
                    data-tone={filterTones[key]}
                    aria-pressed={filter === key}
                    onClick={() => setFilter(key)}
                  >
                    {t(`peers.filter.${key}`)} {counts[key]}
                  </button>
                ))}
              </div>
              <IconButton
                variant="outline"
                className={css.refresh}
                aria-label={t('refresh')}
                title={t('refresh')}
                onClick={onChanged}
              >
                <Retry size={14} />
              </IconButton>
              <Button variant="primary" size="sm" onClick={openPairing}>
                <Plus size={14} />
                {t('peers.pairNew')}
              </Button>
            </div>
          </div>
          {peers.length === 0 ? (
            <EmptyState
              message={t('peers.empty')}
              action={
                <Button variant="primary" onClick={openPairing}>
                  {t('peers.pairNew')}
                </Button>
              }
            />
          ) : visible.length === 0 ? (
            <EmptyState
              announce
              message={t('peers.filterEmpty')}
              action={
                <Button
                  onClick={() => {
                    setQuery('')
                    setFilter('all')
                  }}
                >
                  {t('peers.clearFilters')}
                </Button>
              }
            />
          ) : (
            <ul className={css.list}>
              {visible.map((peer) => {
                const enabled = peer.enabled !== false
                const state = peerState(peer)
                const rowBusy = operation?.nodeId === peer.nodeId
                const probingHere = probingNodeIds.has(peer.nodeId)
                const error = rowError?.nodeId === peer.nodeId ? rowError.code : undefined
                const expandedHere = expanded === peer.nodeId
                const via = transportVia(peer, peers, local, t)
                const { mode, tone } = transportModeTag(peer)
                const queuedRetries = peer.outbox?.dmQueued ?? 0
                return (
                  <li key={peer.nodeId} className={css.item} data-disabled={!enabled || undefined}>
                    <div className={css.main}>
                      <div className={css.identity}>
                        <Avatar
                          className={css.peerAvatar}
                          name={peer.name}
                          id={peer.nodeId}
                          size={40}
                        />
                        <div className={css.identityText}>
                          <div className={css.nameRow}>
                            <span className={css.name}>{peer.name}</span>
                            <IconButton
                              className={css.pencil}
                              variant="ghost"
                              aria-label={t('peers.editName')}
                              title={t('peers.editName')}
                              onClick={() => focusName(peer)}
                            >
                              <Pencil size={13} />
                            </IconButton>
                            {healthPill(peer, t)}
                            {state === 'degraded' && queuedRetries > 0 && (
                              <Tag tone="warning">
                                {t('peers.pendingRetries', { count: queuedRetries })}
                              </Tag>
                            )}
                          </div>
                          <div className={css.idRow}>
                            <span className={css.nodeId}>
                              <bdi>{peer.nodeId}</bdi>
                            </span>
                            <IconButton
                              variant="ghost"
                              aria-label={t('peers.copyId')}
                              title={t('peers.copyId')}
                              onClick={() => void copyNodeId(peer)}
                            >
                              <Copy size={13} />
                            </IconButton>
                            {capabilityTags(peer, t)}
                          </div>
                        </div>
                      </div>
                      <div className={css.controls}>
                        <span className={css.enableGroup}>
                          <span className={css.enableLabel}>
                            {t(enabled ? 'peers.enabled' : 'peers.disabled')}
                          </span>
                          <Switch
                            checked={enabled}
                            disabled={busy}
                            aria-label={t('peers.detail.enableTitle')}
                            onChange={(event) => void setEnabled(peer, event.currentTarget.checked)}
                          >
                            {''}
                          </Switch>
                        </span>
                        <div className={css.buttons}>
                          <Button
                            size="sm"
                            disabled={!enabled || probingHere}
                            aria-busy={probingHere || undefined}
                            onClick={() => void probePeer(peer)}
                          >
                            {t(probingHere ? 'peers.probing' : 'peers.probe')}
                          </Button>
                          <Button size="sm" onClick={() => onOpenRelay(peer.nodeId)}>
                            {t('peers.relay')}
                          </Button>
                          <Button
                            size="sm"
                            aria-expanded={expandedHere}
                            onClick={() => toggleDetails(peer)}
                          >
                            {t(expandedHere ? 'peers.hideDetails' : 'peers.details')}
                          </Button>
                          <Button size="sm" variant="danger" onClick={() => openUnbind(peer)}>
                            {t('peers.unbind')}
                          </Button>
                        </div>
                      </div>
                    </div>
                    <div className={css.divider} />
                    <div className={css.transport}>
                      <div className={css.transportMain}>
                        <Tag tone={tone} className={css.transportTag}>
                          {t(`peers.transport.mode.${mode}`)}
                        </Tag>
                        {via && (
                          <Tag tone="warning" className={css.transportTag}>
                            {t('peers.transport.via', { name: via })}
                          </Tag>
                        )}
                        <span className={css.summary}>
                          <bdi>{transportSummary(peer, t)}</bdi>
                        </span>
                      </div>
                      <div className={css.chat}>
                        <span className={css.chatLabel}>{t('peers.openChat')}</span>
                        {peer.actors.length > 0 ? (
                          peer.actors.map((actor) => (
                            <Button
                              key={actor}
                              size="sm"
                              className={css.actor}
                              aria-label={t('peers.openChatWith', { actor })}
                              onClick={() => onOpenChat(peer, actor)}
                            >
                              <Plus size={12} />
                              {actor}
                            </Button>
                          ))
                        ) : (
                          <span className={css.muted}>{t('peers.noActors')}</span>
                        )}
                      </div>
                    </div>
                    {error && (
                      <p className={css.error} role="alert">
                        {t(`error.${error}`)}
                      </p>
                    )}
                    {expandedHere && (
                      <PeerDetail
                        key={peer.nodeId}
                        api={api}
                        peer={peer}
                        peers={peers}
                        local={local}
                        t={t}
                        rowBusy={rowBusy || busy}
                        onSetEnabled={setEnabled}
                        onOpenRelay={onOpenRelay}
                        onCollapse={() => toggleDetails(peer)}
                        onChanged={onChanged}
                        registerNameInput={registerNameInput}
                      />
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </section>
      <section className={adminClass('cwg-card')} aria-labelledby={pairingTitle}>
        <div className={css.pairingCard}>
          <div className={css.pairingHead}>
            <button
              type="button"
              className={css.pairingToggle}
              aria-expanded={pairingOpen}
              aria-controls={pairingBodyId}
              onClick={() => onPairingOpenChange(!pairingOpen)}
            >
              <ChevronDown
                size={14}
                className={pairingOpen ? css.pairingChevronOpen : css.pairingChevron}
              />
              <span id={pairingTitle}>{t('peers.pairing.title')}</span>
            </button>
            <p className={css.pairingHint}>{t('peers.pairing.help')}</p>
          </div>
          <div
            id={pairingBodyId}
            ref={pairingArea}
            className={css.pairingBody}
            hidden={!pairingOpen}
          >
            {pairing}
          </div>
        </div>
      </section>
      {unbind && (
        <ConfirmDialog
          className={css.dialog}
          title={t('peers.unbind.title', { name: unbind.name })}
          cancelLabel={t('peers.unbind.cancel')}
          confirmLabel={t(unbindBusy ? 'peers.unbind.working' : 'peers.unbind.confirm')}
          busy={unbindBusy}
          onDismiss={() => {
            if (unbindBusy) return
            setUnbind(undefined)
            setPurgeDmHistory(false)
            setUnbindError(undefined)
          }}
          onConfirm={() => void confirmUnbind()}
        >
          <div className={css.dialogBody}>
            <p className={css.dialogIntro}>{t('peers.unbind.intro', { nodeId: unbind.nodeId })}</p>
            <NoticeBanner tone="warning">{t('peers.unbind.warning')}</NoticeBanner>
            <div className={css.impact}>
              <h3 className={css.impactTitle}>{t('peers.unbind.impactTitle')}</h3>
              <ul className={css.impactList}>
                {unbindImpact(unbind, purgeDmHistory, t).map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
            <label className={css.purge}>
              <Checkbox
                className={css.purgeBox}
                checked={purgeDmHistory}
                disabled={unbindBusy}
                onChange={(event) => setPurgeDmHistory(event.currentTarget.checked)}
              />
              <span className={css.purgeText}>
                <span className={css.purgeLabel}>{t('peers.unbind.purgeLabel')}</span>
                <span className={css.purgeHint}>{t('peers.unbind.purgeHint')}</span>
              </span>
            </label>
            {unbindError && (
              <p className={css.error} role="alert">
                {t(`error.${unbindError}`)}
              </p>
            )}
          </div>
        </ConfirmDialog>
      )}
    </>
  )
}

/** One peer's inline editor: local name, enablement, endpoint, transport,
    encrypted identity summary, and a same-node pairing refresh. */
function PeerDetail({
  api,
  peer,
  peers,
  local,
  t,
  rowBusy,
  onSetEnabled,
  onOpenRelay,
  onCollapse,
  onChanged,
  registerNameInput,
}: {
  api: ImAdminApi
  peer: HumanImPeer
  peers: readonly HumanImPeer[]
  local: HumanImIdentity
  t: Translate
  rowBusy: boolean
  onSetEnabled: (peer: HumanImPeer, enabled: boolean) => void
  onOpenRelay: (nodeId: string) => void
  onCollapse: () => void
  onChanged: () => void
  registerNameInput: (nodeId: string, element: HTMLInputElement | null) => void
}) {
  const scope = useOwnedSignal()
  const notify = useToast()
  const [nameValue, setNameValue] = useState(peer.customName ?? peer.name)
  const [endpointValue, setEndpointValue] = useState(peer.endpoint)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState<'name' | 'restore' | 'endpoint' | 'pairing'>()
  const [error, setError] = useState<FieldError>()
  const [pairingTooLong, setPairingTooLong] = useState(false)
  const enabled = peer.enabled !== false

  // A refresh polling cycle must not overwrite an in-progress draft, but a
  // successful write (or a pairing refresh) has to reach these fields.
  useEffect(() => {
    setNameValue(peer.customName ?? peer.name)
  }, [peer.customName, peer.name])
  useEffect(() => {
    setEndpointValue(peer.endpoint)
  }, [peer.endpoint])

  const paired = relativeTime(peer.pairedAt, t)
  const verified = relativeTime(peer.health?.lastVerifiedAt, t)
  const pairingText = [
    paired ? t('peers.detail.paired', { time: paired }) : undefined,
    verified ? t('peers.detail.verified', { time: verified }) : t('peers.detail.neverVerified'),
    t('peers.detail.outbox', {
      queued: (peer.outbox?.dmQueued ?? 0) + (peer.outbox?.roomPending ?? 0),
      failed: peer.outbox?.dmFailed ?? 0,
    }),
  ]
    .filter(Boolean)
    .join(' · ')
  const via = transportVia(peer, peers, local, t)
  const key = shortKey(peer.publicKey)
  const displayName = peerDisplayName(nameValue)
  const nameTooLong = displayName.tooLong
  const pairing = pairingInput(code)

  async function saveName() {
    const signal = scope.current?.signal
    if (!signal || busy || rowBusy) return
    if (nameTooLong) {
      setError({ field: 'name', code: 'invalid_display_name' })
      return
    }
    setBusy('name')
    setError(undefined)
    try {
      const updated = await api.invoke<HumanImPeer>(
        'updatePeer',
        { nodeId: peer.nodeId, displayName: displayName.displayName },
        signal,
      )
      if (signal.aborted) return
      setNameValue(updated.customName ?? updated.name)
      notify({ message: t('peers.nameSaved') })
      onChanged()
    } catch (failure) {
      if (!signal.aborted) setError({ field: 'name', code: errorCode(failure) })
    } finally {
      if (!signal.aborted) setBusy(undefined)
    }
  }

  async function restoreName() {
    const signal = scope.current?.signal
    if (!signal || busy || rowBusy) return
    setBusy('restore')
    setError(undefined)
    try {
      const updated = await api.invoke<HumanImPeer>(
        'updatePeer',
        { nodeId: peer.nodeId, displayName: null },
        signal,
      )
      if (signal.aborted) return
      setNameValue(updated.name)
      notify({ message: t('peers.nameRestored') })
      onChanged()
    } catch (failure) {
      if (!signal.aborted) setError({ field: 'name', code: errorCode(failure) })
    } finally {
      if (!signal.aborted) setBusy(undefined)
    }
  }

  function triggerAutoProbe(target: HumanImPeer) {
    const signal = scope.current?.signal
    if (!signal || target.enabled === false) return
    void api
      .invoke<unknown>('probePeer', { nodeId: target.nodeId }, signal)
      .then((raw) => {
        if (signal.aborted || !isPeerProbeResult(raw)) return
        notify({ message: probeToastMessage(raw, target, t) })
        onChanged()
      })
      .catch(() => undefined)
  }

  async function saveEndpoint() {
    const signal = scope.current?.signal
    if (!signal || busy || rowBusy) return
    const endpoint = endpointValue.trim()
    if (!endpoint) {
      setError({ field: 'endpoint', code: 'invalid_endpoint' })
      return
    }
    setBusy('endpoint')
    setError(undefined)
    try {
      const updated = await api.invoke<HumanImPeer>(
        'updatePeer',
        { nodeId: peer.nodeId, endpoint },
        signal,
      )
      if (signal.aborted) return
      setEndpointValue(updated.endpoint)
      notify({ message: t('peers.endpointSaved') })
      onChanged()
      triggerAutoProbe(updated)
    } catch (failure) {
      if (!signal.aborted) setError({ field: 'endpoint', code: errorCode(failure) })
    } finally {
      if (!signal.aborted) setBusy(undefined)
    }
  }

  async function refreshPairing() {
    const signal = scope.current?.signal
    if (!signal || busy || rowBusy || !pairing.code) return
    if (pairing.tooLong) {
      setPairingTooLong(true)
      return
    }
    setBusy('pairing')
    setError(undefined)
    setPairingTooLong(false)
    try {
      const updated = await api.invoke<HumanImPeer>(
        'addPairing',
        { code: pairing.code, expectedNodeId: peer.nodeId },
        signal,
      )
      if (signal.aborted) return
      setCode('')
      notify({ message: t('peers.pairingRefreshed') })
      onChanged()
      triggerAutoProbe(updated ?? peer)
    } catch (failure) {
      if (!signal.aborted) setError({ field: 'pairing', code: errorCode(failure) })
    } finally {
      if (!signal.aborted) setBusy(undefined)
    }
  }

  return (
    <div className={css.detail}>
      <div className={css.detailHead}>
        <div className={css.detailIdentity}>
          <Avatar className={css.peerAvatar} name={peer.name} id={peer.nodeId} size={40} />
          <div className={css.detailTitles}>
            <div className={css.nameRow}>
              <span className={css.detailName}>{peer.name}</span>
              {healthPill(peer, t)}
            </div>
            <p className={css.detailMeta}>
              <bdi>{peer.nodeId}</bdi>
              {peer.originalName && (
                <>
                  <span aria-hidden="true"> · </span>
                  {t('peers.detail.originalName', { name: peer.originalName })}
                </>
              )}
            </p>
          </div>
        </div>
        <Button size="sm" onClick={onCollapse}>
          {t('peers.hideDetails')}
        </Button>
      </div>
      <div className={css.divider} />

      <div className={css.section}>
        <h3 className={css.sectionTitle}>{t('peers.detail.nameTitle')}</h3>
        <div className={css.fieldRow}>
          <Input
            ref={(element) => registerNameInput(peer.nodeId, element)}
            aria-label={t('peers.detail.nameLabel')}
            aria-invalid={nameTooLong || error?.field === 'name' || undefined}
            maxLength={PEER_DISPLAY_NAME_MAX}
            autoComplete="off"
            value={nameValue}
            placeholder={peer.originalName ?? peer.name}
            onChange={(event) => {
              setNameValue(event.currentTarget.value)
              setError((current) => (current?.field === 'name' ? undefined : current))
            }}
          />
          <Button
            variant="primary"
            disabled={busy !== undefined || rowBusy || nameTooLong}
            onClick={() => void saveName()}
          >
            {t(busy === 'name' ? 'peers.detail.saving' : 'peers.detail.save')}
          </Button>
          <Button
            disabled={busy !== undefined || rowBusy || !peer.customName}
            onClick={() => void restoreName()}
          >
            {t('peers.detail.restoreName')}
          </Button>
        </div>
        <p className={css.hint}>{t('peers.detail.nameHint')}</p>
        {error?.field === 'name' && (
          <p className={css.error} role="alert">
            {t(`error.${error.code}`)}
          </p>
        )}
      </div>

      <div className={css.enableCard}>
        <div className={css.enableText}>
          <h3 className={css.sectionTitle}>{t('peers.detail.enableTitle')}</h3>
          <p className={css.hint}>{t('peers.detail.enableHint')}</p>
        </div>
        <Switch
          checked={enabled}
          disabled={busy !== undefined || rowBusy}
          aria-label={t('peers.detail.enableTitle')}
          onChange={(event) => onSetEnabled(peer, event.currentTarget.checked)}
        >
          {''}
        </Switch>
      </div>

      <div className={css.section}>
        <h3 className={css.sectionTitle}>{t('peers.detail.endpointTitle')}</h3>
        <div className={css.fieldRow}>
          <Input
            type="url"
            aria-label={t('peers.detail.endpointLabel')}
            aria-invalid={error?.field === 'endpoint' || undefined}
            maxLength={2048}
            autoComplete="off"
            spellCheck={false}
            value={endpointValue}
            onChange={(event) => {
              setEndpointValue(event.currentTarget.value)
              setError((current) => (current?.field === 'endpoint' ? undefined : current))
            }}
          />
          <Button
            disabled={busy !== undefined || rowBusy || endpointValue.trim() === peer.endpoint}
            onClick={() => void saveEndpoint()}
          >
            {t(busy === 'endpoint' ? 'peers.detail.updating' : 'peers.detail.updateEndpoint')}
          </Button>
        </div>
        {error?.field === 'endpoint' && (
          <p className={css.error} role="alert">
            {t(`error.${error.code}`)}
          </p>
        )}
        {(peer.transport?.mode === 'relay' || peer.transport?.relayInvalid) && (
          <NoticeBanner
            tone={peer.transport.relayInvalid ? 'warning' : 'info'}
            actions={
              <Button variant="ghost" size="sm" onClick={() => onOpenRelay(peer.nodeId)}>
                {t('peers.detail.manageRelay')}
              </Button>
            }
          >
            <span className={css.bannerText}>
              {t(
                peer.transport.relayInvalid
                  ? 'peers.detail.relayInvalid'
                  : 'peers.detail.relayActive',
              )}
            </span>
            {peer.transport.relayUrl && (
              <>
                {' '}
                <bdi className={css.bannerUrl}>{peer.transport.relayUrl}</bdi>
              </>
            )}
          </NoticeBanner>
        )}
        {peer.transport?.mode === 'multi_hop' && (
          <NoticeBanner
            tone="info"
            actions={
              <Button variant="ghost" size="sm" onClick={() => onOpenRelay(peer.nodeId)}>
                {t('peers.detail.manageRelay')}
              </Button>
            }
          >
            {t('peers.detail.multiHop', {
              name: via ?? peer.transport.nextHopNodeId ?? '',
              count: peer.transport.relatedRouteCount ?? 0,
            })}
          </NoticeBanner>
        )}
      </div>

      <div className={css.cryptoCard}>
        <h3 className={css.sectionTitle}>{t('peers.detail.cryptoTitle')}</h3>
        <dl className={css.cryptoList}>
          {key && (
            <div className={css.cryptoRow}>
              <dt>{t('peers.detail.publicKey')}</dt>
              <dd>
                <code className={css.code} title={peer.publicKey}>
                  {key}
                </code>
                {peer.encKeyEpoch !== undefined && (
                  <span className={css.cryptoHint}>
                    {' '}
                    {t('peers.detail.keyEpochBadge', { epoch: peer.encKeyEpoch })}
                  </span>
                )}
              </dd>
            </div>
          )}
          <div className={css.cryptoRow}>
            <dt>{t('peers.detail.actors')}</dt>
            <dd className={css.code}>{peer.actors.join(' · ')}</dd>
          </div>
          <div className={css.cryptoRow}>
            <dt>{t('peers.detail.pairing')}</dt>
            <dd className={css.cryptoTime}>{pairingText}</dd>
          </div>
        </dl>
      </div>

      <div className={css.section}>
        <h3 className={css.sectionTitle}>{t('peers.detail.refreshTitle')}</h3>
        <Textarea
          rows={3}
          dir="ltr"
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          aria-label={t('peers.detail.refreshPlaceholder')}
          placeholder={t('peers.detail.refreshPlaceholder')}
          aria-invalid={pairingTooLong || error?.field === 'pairing' || undefined}
          value={code}
          onChange={(event) => {
            setCode(event.currentTarget.value)
            setPairingTooLong(false)
            setError((current) => (current?.field === 'pairing' ? undefined : current))
          }}
        />
        <div className={css.refreshRow}>
          <p className={css.hint}>{t('peers.detail.refreshHelp')}</p>
          <Button
            variant="primary"
            disabled={
              busy !== undefined || rowBusy || !pairing.code || (pairing.tooLong && pairingTooLong)
            }
            onClick={() => void refreshPairing()}
          >
            {t(busy === 'pairing' ? 'peers.detail.verifying' : 'peers.detail.refreshSubmit')}
          </Button>
        </div>
        {pairingTooLong && (
          <p className={css.error} role="alert">
            {t('pairing.tooLong')}
          </p>
        )}
        {error?.field === 'pairing' && (
          <p className={css.error} role="alert">
            {t(`error.${error.code}`)}
          </p>
        )}
      </div>

      {!enabled && (
        <NoticeBanner
          tone="warning"
          title={t('peers.detail.disabledTitle')}
          actions={
            <Button
              size="sm"
              disabled={busy !== undefined || rowBusy}
              onClick={() => onSetEnabled(peer, true)}
            >
              {t('peers.detail.reenable')}
            </Button>
          }
        >
          {t('peers.detail.disabledNotice')}
        </NoticeBanner>
      )}
    </div>
  )
}
