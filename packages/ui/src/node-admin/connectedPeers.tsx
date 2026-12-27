import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  Avatar,
  Button,
  Checkbox,
  EmptyState,
  Field,
  IconButton,
  Input,
  Menu,
  MenuRow,
  Pill,
  Popover,
  SearchField,
  Switch,
  TabPanel,
  Tabs,
  Tag,
  Textarea,
  useToast,
} from '../primitives/index.js'
import {
  ConfirmDialog,
  CopyButton,
  Dialog,
  Drawer,
  KeyValueList,
  NoticeBanner,
  SectionCard,
} from '../patterns/index.js'
import { usePortalContainer } from '../hooks/portal.js'
import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import { More, Pencil, Plus, Retry } from '../icons/index.js'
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
type PeerDrawerTab = 'config' | 'identity'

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
      <Tag shape="pill" tone="muted">
        {t('peers.health.disabled')}
      </Tag>
    )
  }
  if (peer.pairingState === 'pending_outbound') {
    return (
      <Tag shape="pill" dot tone="warning">
        {t('peers.health.pendingApproval')}
      </Tag>
    )
  }
  const tone = state === 'online' ? 'success' : state === 'degraded' ? 'danger' : 'warning'
  return (
    <Tag shape="pill" dot tone={tone}>
      {t(
        state === 'online'
          ? 'peers.health.online'
          : state === 'degraded'
            ? 'peers.health.degradedPlain'
            : 'peers.health.unknown',
      )}
    </Tag>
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
  const rooms = peer.rooms
  if (rooms) {
    if (rooms.hostedMemberRooms > 0)
      items.push(t('peers.unbind.hostedMemberRooms', { count: rooms.hostedMemberRooms }))
    if (rooms.hostedOwnerRooms > 0)
      items.push(t('peers.unbind.hostedOwnerRooms', { count: rooms.hostedOwnerRooms }))
    if (rooms.remoteHostedRooms > 0)
      items.push(t('peers.unbind.remoteHostedRooms', { count: rooms.remoteHostedRooms }))
    if (rooms.remoteOwnedRooms > 0)
      items.push(t('peers.unbind.remoteOwnedRooms', { count: rooms.remoteOwnedRooms }))
  }
  const routes = peer.transport?.relatedRouteCount ?? 0
  if (routes > 0) items.push(t('peers.unbind.routes', { count: routes }))
  if (peer.transport?.relayUrl) items.push(t('peers.unbind.relay'))
  else if (peer.transport?.relayInvalid) items.push(t('peers.unbind.relayInvalid'))
  const queued = peer.outbox?.roomPending ?? 0
  if (queued > 0) items.push(t('peers.unbind.rooms', { count: queued }))
  const relayQueued = peer.outbox?.relayQueued ?? 0
  if (relayQueued > 0) items.push(t('peers.unbind.relayQueued', { count: relayQueued }))
  const failed = peer.outbox?.dmFailed ?? 0
  if (purgeDmHistory && failed > 0) items.push(t('peers.unbind.dmFailed', { count: failed }))
  const dmQueued = peer.outbox?.dmQueued ?? 0
  if (dmQueued > 0) items.push(t('peers.unbind.pendingDm', { count: dmQueued }))
  if (!items.length) items.push(t('peers.unbind.none'))
  return items
}

function shortKey(value: string | undefined): string | undefined {
  if (!value) return undefined
  return value.length <= 24 ? value : `${value.slice(0, 8)}…${value.slice(-8)}`
}

/** Inline Popover editor for renaming a peer's local display name without
    opening the full peer management Drawer. */
function QuickRenameForm({
  api,
  peer,
  t,
  disabled,
  onChanged,
  onClose,
}: {
  api: ImAdminApi
  peer: HumanImPeer
  t: Translate
  disabled: boolean
  onChanged: () => void
  onClose: () => void
}) {
  const scope = useOwnedSignal()
  const notify = useToast()
  const formRef = useRef<HTMLFormElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const { guards: guardComposition } = useCompositionGuard(formRef)
  const [nameValue, setNameValue] = useState(peer.customName ?? peer.name)
  const [busy, setBusy] = useState<'save' | 'restore'>()
  const [error, setError] = useState<ErrorCode>()
  const displayName = peerDisplayName(nameValue)
  const nameTooLong = displayName.tooLong

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true })
    inputRef.current?.select()
  }, [])

  async function save(event: FormEvent) {
    event.preventDefault()
    const signal = scope.current?.signal
    if (!signal || busy || disabled) return
    if (nameTooLong) {
      setError('invalid_display_name')
      return
    }
    setBusy('save')
    setError(undefined)
    try {
      await api.invoke<HumanImPeer>(
        'updatePeer',
        { nodeId: peer.nodeId, displayName: displayName.displayName },
        signal,
      )
      if (signal.aborted) return
      notify({ message: t('peers.nameSaved') })
      onChanged()
      onClose()
    } catch (failure) {
      if (!signal.aborted) setError(errorCode(failure))
    } finally {
      if (!signal.aborted) setBusy(undefined)
    }
  }

  async function restore() {
    const signal = scope.current?.signal
    if (!signal || busy || disabled) return
    setBusy('restore')
    setError(undefined)
    try {
      await api.invoke<HumanImPeer>(
        'updatePeer',
        { nodeId: peer.nodeId, displayName: null },
        signal,
      )
      if (signal.aborted) return
      notify({ message: t('peers.nameRestored') })
      onChanged()
      onClose()
    } catch (failure) {
      if (!signal.aborted) setError(errorCode(failure))
    } finally {
      if (!signal.aborted) setBusy(undefined)
    }
  }

  const errorText = nameTooLong
    ? t('error.invalid_display_name')
    : error
      ? t(`error.${error}`)
      : undefined

  return (
    <form ref={formRef} className={css.quickRename} onSubmit={(event) => void save(event)}>
      <Field label={t('peers.detail.nameTitle')} error={errorText}>
        {(control) => (
          <Input
            {...control}
            ref={inputRef}
            aria-label={t('peers.detail.nameLabel')}
            maxLength={PEER_DISPLAY_NAME_MAX}
            autoComplete="off"
            value={nameValue}
            placeholder={peer.originalName ?? peer.name}
            onKeyDown={(event) => {
              if (guardComposition(event.nativeEvent)) return
              if (event.key === 'Enter') {
                event.preventDefault()
                formRef.current?.requestSubmit()
              }
            }}
            onChange={(event) => {
              setNameValue(event.currentTarget.value)
              if (error) setError(undefined)
            }}
          />
        )}
      </Field>
      {peer.originalName && (
        <p className={css.hint}>{t('peers.detail.originalName', { name: peer.originalName })}</p>
      )}
      <div className={css.quickRenameActions}>
        <Button
          type="submit"
          variant="primary"
          size="sm"
          disabled={busy !== undefined || disabled || nameTooLong}
        >
          {t(busy === 'save' ? 'peers.detail.saving' : 'peers.detail.save')}
        </Button>
        {peer.customName && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy !== undefined || disabled}
            onClick={() => void restore()}
          >
            {t('peers.detail.restoreName')}
          </Button>
        )}
      </div>
    </form>
  )
}

/** Overflow menu for less frequent row actions (relay management and unbind). */
function PeerRowActionsMenu({
  peer,
  t,
  onOpenRelay,
  onOpenUnbind,
}: {
  peer: HumanImPeer
  t: Translate
  onOpenRelay: (nodeId: string) => void
  onOpenUnbind: (peer: HumanImPeer) => void
}) {
  const [open, setOpen] = useState(false)
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const portal = usePortalContainer(open ? anchor : null)

  return (
    <>
      <IconButton
        ref={setAnchor}
        variant="ghost"
        size="sm"
        aria-label={t('peers.moreActions', { name: peer.name })}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <More size={14} />
      </IconButton>
      {open && portal && anchor && (
        <Menu
          container={portal}
          anchor={anchor}
          aria-label={t('peers.moreActions', { name: peer.name })}
          onDismiss={(reason) => {
            setOpen(false)
            if (reason === 'escape') anchor.focus()
          }}
        >
          <MenuRow
            onClick={() => {
              setOpen(false)
              onOpenRelay(peer.nodeId)
            }}
          >
            {t('peers.relay')}
          </MenuRow>
          <MenuRow
            className={css.menuDanger}
            onClick={() => {
              setOpen(false)
              onOpenUnbind(peer)
            }}
          >
            {t('peers.unbind')}
          </MenuRow>
        </Menu>
      )}
    </>
  )
}

/** The connected-peer manager: search, status filters, slim per-peer rows with
    quick-rename Popover & overflow Menu, right-side peer management Drawer,
    unbind confirmation, and centered pairing Dialog. */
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
  const scope = useOwnedSignal()
  const notify = useToast()
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<PeerFilter>('all')
  const [detailNodeId, setDetailNodeId] = useState<string>()
  const [operation, setOperation] = useState<Operation>()
  const [probingNodeIds, setProbingNodeIds] = useState<ReadonlySet<string>>(() => new Set())
  const [rowError, setRowError] = useState<{ nodeId: string; code: ErrorCode }>()
  const [unbind, setUnbind] = useState<HumanImPeer>()
  const [purgeDmHistory, setPurgeDmHistory] = useState(false)
  const [unbindBusy, setUnbindBusy] = useState(false)
  const [unbindError, setUnbindError] = useState<ErrorCode>()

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
  const detailPeer = useMemo(
    () => (detailNodeId ? peers.find((peer) => peer.nodeId === detailNodeId) : undefined),
    [peers, detailNodeId],
  )

  useEffect(() => {
    if (unbind && !peers.some((peer) => peer.nodeId === unbind.nodeId)) {
      setUnbind(undefined)
      setPurgeDmHistory(false)
      setUnbindError(undefined)
    }
  }, [peers, unbind])

  useEffect(() => {
    if (detailNodeId && !peers.some((peer) => peer.nodeId === detailNodeId)) {
      setDetailNodeId(undefined)
    }
  }, [peers, detailNodeId])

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
      setDetailNodeId((current) => (current === target.nodeId ? undefined : current))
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
      <SectionCard
        className={`${adminClass('cwg-card')} ${css.panel}`}
        title={t('peers.title')}
        description={t('peers.description')}
        badge={{ label: t('peers.count', { count: peers.length }), tone: 'accent' }}
        badgeShape="pill"
        action={
          <div className={css.headActions}>
            <Button
              variant="primary"
              size="sm"
              data-peers-open-pairing=""
              onClick={() => onPairingOpenChange(true)}
            >
              <Plus size={14} />
              {t('peers.pairNew')}
            </Button>
            <IconButton
              variant="outline"
              size="sm"
              className={css.refresh}
              aria-label={t('refresh')}
              title={t('refresh')}
              onClick={onChanged}
            >
              <Retry size={14} />
            </IconButton>
          </div>
        }
      >
        {peers.length > 0 && (
          <div className={css.toolbar}>
            <SearchField
              className={css.searchInput}
              autoComplete="off"
              aria-label={t('peers.search')}
              placeholder={t('peers.search')}
              value={query}
              onChange={setQuery}
            />
            <div className={css.filters} role="group" aria-label={t('peers.filter.label')}>
              {FILTERS.map((key) => (
                <Pill key={key} pressed={filter === key} onClick={() => setFilter(key)}>
                  {t(`peers.filter.${key}`)} {counts[key]}
                </Pill>
              ))}
            </div>
          </div>
        )}

        {peers.length === 0 ? (
          <EmptyState
            message={t('peers.empty')}
            action={
              <Button variant="primary" onClick={() => onPairingOpenChange(true)}>
                <Plus size={14} />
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
                variant="outline"
                size="sm"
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
              const probingHere = probingNodeIds.has(peer.nodeId)
              const error = rowError?.nodeId === peer.nodeId ? rowError.code : undefined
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
                          <Popover
                            label={t('peers.quickName.label')}
                            minWidth={280}
                            content={({ close }) => (
                              <QuickRenameForm
                                key={peer.nodeId}
                                api={api}
                                peer={peer}
                                t={t}
                                disabled={busy}
                                onChanged={onChanged}
                                onClose={close}
                              />
                            )}
                          >
                            {(trigger) => (
                              <IconButton
                                {...trigger}
                                className={css.pencil}
                                variant="ghost"
                                aria-label={t('peers.editName')}
                                title={t('peers.editName')}
                              >
                                <Pencil size={13} />
                              </IconButton>
                            )}
                          </Popover>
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
                          <CopyButton
                            iconOnly
                            size="sm"
                            variant="ghost"
                            value={peer.nodeId}
                            label={t('peers.copyId')}
                            copiedLabel={t('copy.copied')}
                            failedLabel={t('copy.failed')}
                            onCopied={() => notify({ message: t('peers.copiedId') })}
                            onError={() => notify({ message: t('governance.copyFailed') })}
                          />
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
                          variant="outline"
                          disabled={!enabled || probingHere}
                          aria-busy={probingHere || undefined}
                          onClick={() => void probePeer(peer)}
                        >
                          {t(probingHere ? 'peers.probing' : 'peers.probe')}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => setDetailNodeId(peer.nodeId)}
                        >
                          {t('peers.details')}
                        </Button>
                        <PeerRowActionsMenu
                          peer={peer}
                          t={t}
                          onOpenRelay={onOpenRelay}
                          onOpenUnbind={openUnbind}
                        />
                      </div>
                    </div>
                  </div>
                  <div className={css.divider} />
                  <div className={css.transport}>
                    <div className={css.transportMain}>
                      <Tag tone={tone} className={css.transportTag}>
                        {t(`peers.transport.mode.${mode}`)}
                      </Tag>
                      {peer.transport?.reverseConnected && (
                        <Tag tone="accent" className={css.transportTag}>
                          {t('peers.transport.reverseConnected')}
                        </Tag>
                      )}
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
                    <NoticeBanner tone="danger" role="alert">
                      {t(`error.${error}`)}
                    </NoticeBanner>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </SectionCard>

      {pairingOpen && (
        <Dialog
          size="md"
          eyebrow={t('peers.pairing.dialogEyebrow')}
          title={t('peers.pairing.title')}
          description={t('peers.pairing.dialogDesc')}
          closeLabel={t('peers.pairing.close')}
          onDismiss={() => onPairingOpenChange(false)}
        >
          {pairing}
        </Dialog>
      )}

      {detailPeer && (
        <PeerDetailDrawer
          key={detailPeer.nodeId}
          api={api}
          peer={detailPeer}
          peers={peers}
          local={local}
          t={t}
          rowBusy={busy}
          onSetEnabled={setEnabled}
          onOpenRelay={(nodeId) => {
            setDetailNodeId(undefined)
            onOpenRelay(nodeId)
          }}
          onOpenUnbind={openUnbind}
          onChanged={onChanged}
          onDismiss={() => setDetailNodeId(undefined)}
        />
      )}

      {unbind && (
        <ConfirmDialog
          className={css.dialog}
          title={t('peers.unbind.title', { name: unbind.name })}
          cancelLabel={t('peers.unbind.cancel')}
          confirmLabel={t(unbindBusy ? 'peers.unbind.working' : 'peers.unbind.confirm')}
          busy={unbindBusy}
          error={unbindError ? t(`error.${unbindError}`) : undefined}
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
          </div>
        </ConfirmDialog>
      )}
    </>
  )
}

/** One peer's management Drawer: tabbed view separating connection/config from
    cryptographic identity summary and same-node pairing refresh. */
function PeerDetailDrawer({
  api,
  peer,
  peers,
  local,
  t,
  rowBusy,
  onSetEnabled,
  onOpenRelay,
  onOpenUnbind,
  onChanged,
  onDismiss,
}: {
  api: ImAdminApi
  peer: HumanImPeer
  peers: readonly HumanImPeer[]
  local: HumanImIdentity
  t: Translate
  rowBusy: boolean
  onSetEnabled: (peer: HumanImPeer, enabled: boolean) => void
  onOpenRelay: (nodeId: string) => void
  onOpenUnbind: (peer: HumanImPeer) => void
  onChanged: () => void
  onDismiss: () => void
}) {
  const tabsId = useId()
  const scope = useOwnedSignal()
  const notify = useToast()
  const [tab, setTab] = useState<PeerDrawerTab>('config')
  const [nameValue, setNameValue] = useState(peer.customName ?? peer.name)
  const [endpointValue, setEndpointValue] = useState(peer.endpoint)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState<'name' | 'restore' | 'endpoint' | 'pairing'>()
  const [error, setError] = useState<FieldError>()
  const [pairingTooLong, setPairingTooLong] = useState(false)
  const enabled = peer.enabled !== false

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

  const nameErrorText = nameTooLong
    ? t('error.invalid_display_name')
    : error?.field === 'name'
      ? t(`error.${error.code}`)
      : undefined
  const endpointErrorText = error?.field === 'endpoint' ? t(`error.${error.code}`) : undefined
  const pairingErrorText = pairingTooLong
    ? t('pairing.tooLong')
    : error?.field === 'pairing'
      ? t(`error.${error.code}`)
      : undefined

  return (
    <Drawer
      size="md"
      eyebrow={t('peers.drawer.eyebrow')}
      title={peer.name}
      description={<bdi>{peer.nodeId}</bdi>}
      closeLabel={t('peers.drawer.close')}
      busy={busy !== undefined}
      onDismiss={onDismiss}
      footer={
        <div className={css.drawerFooter}>
          <div className={css.drawerFooterStart}>
            <Button size="sm" variant="outline" onClick={() => onOpenRelay(peer.nodeId)}>
              {t('peers.relay')}
            </Button>
            <Button size="sm" variant="danger" onClick={() => onOpenUnbind(peer)}>
              {t('peers.unbind')}
            </Button>
          </div>
          <Button size="sm" variant="ghost" disabled={busy !== undefined} onClick={onDismiss}>
            {t('peers.drawer.close')}
          </Button>
        </div>
      }
    >
      <div className={css.detail}>
        <Tabs
          tabsId={tabsId}
          label={t('peers.drawer.tabsLabel')}
          value={tab}
          onChange={setTab}
          options={[
            { value: 'config', label: t('peers.drawer.tabConfig') },
            { value: 'identity', label: t('peers.drawer.tabIdentity') },
          ]}
        />

        <TabPanel tabsId={tabsId} value="config" active={tab === 'config'}>
          <div className={css.drawerPane}>
            <form
              className={css.section}
              onSubmit={(event) => {
                event.preventDefault()
                void saveName()
              }}
            >
              <Field
                label={t('peers.detail.nameTitle')}
                hint={t('peers.detail.nameHint')}
                error={nameErrorText}
              >
                {(control) => (
                  <div className={css.fieldRow}>
                    <Input
                      {...control}
                      aria-label={t('peers.detail.nameLabel')}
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
                      type="submit"
                      variant="primary"
                      size="sm"
                      disabled={busy !== undefined || rowBusy || nameTooLong}
                    >
                      {t(busy === 'name' ? 'peers.detail.saving' : 'peers.detail.save')}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy !== undefined || rowBusy || !peer.customName}
                      onClick={() => void restoreName()}
                    >
                      {t('peers.detail.restoreName')}
                    </Button>
                  </div>
                )}
              </Field>
              {peer.originalName && (
                <p className={css.hint}>
                  {t('peers.detail.originalName', { name: peer.originalName })}
                </p>
              )}
            </form>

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

            <form
              className={css.section}
              onSubmit={(event) => {
                event.preventDefault()
                if (endpointValue.trim() !== peer.endpoint) void saveEndpoint()
              }}
            >
              <Field label={t('peers.detail.endpointTitle')} error={endpointErrorText}>
                {(control) => (
                  <div className={css.fieldRow}>
                    <Input
                      {...control}
                      type="url"
                      aria-label={t('peers.detail.endpointLabel')}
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
                      type="submit"
                      variant="outline"
                      size="sm"
                      disabled={
                        busy !== undefined || rowBusy || endpointValue.trim() === peer.endpoint
                      }
                    >
                      {t(
                        busy === 'endpoint'
                          ? 'peers.detail.updating'
                          : 'peers.detail.updateEndpoint',
                      )}
                    </Button>
                  </div>
                )}
              </Field>
              {(peer.transport?.mode === 'relay' || peer.transport?.relayInvalid) && (
                <NoticeBanner
                  tone={peer.transport.relayInvalid ? 'warning' : 'info'}
                  actions={
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => onOpenRelay(peer.nodeId)}
                    >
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
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => onOpenRelay(peer.nodeId)}
                    >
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
            </form>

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
        </TabPanel>

        <TabPanel tabsId={tabsId} value="identity" active={tab === 'identity'}>
          <div className={css.drawerPane}>
            <div className={css.cryptoCard}>
              <h3 className={css.sectionTitle}>{t('peers.detail.cryptoTitle')}</h3>
              <KeyValueList
                entries={[
                  ...(key && peer.publicKey
                    ? [
                        {
                          id: 'publicKey',
                          term: t('peers.detail.publicKey'),
                          value: (
                            <span className={adminClass('cwim-kv-copy')}>
                              <code className={css.code} title={peer.publicKey}>
                                {key}
                              </code>
                              <CopyButton
                                iconOnly
                                size="sm"
                                variant="ghost"
                                value={peer.publicKey}
                                label={t('peers.copyPublicKey')}
                                copiedLabel={t('copy.copied')}
                                failedLabel={t('copy.failed')}
                                onCopied={() => notify({ message: t('copy.copied') })}
                              />
                              {peer.encKeyEpoch !== undefined && (
                                <span className={css.cryptoHint}>
                                  {t('peers.detail.keyEpochBadge', { epoch: peer.encKeyEpoch })}
                                </span>
                              )}
                            </span>
                          ),
                        },
                      ]
                    : []),
                  {
                    id: 'actors',
                    term: t('peers.detail.actors'),
                    value: <span className={css.code}>{peer.actors.join(' · ')}</span>,
                  },
                  {
                    id: 'pairing',
                    term: t('peers.detail.pairing'),
                    value: <span className={css.cryptoTime}>{pairingText}</span>,
                  },
                ]}
              />
            </div>

            <div className={css.section}>
              <Field
                label={t('peers.detail.refreshTitle')}
                hint={t('peers.detail.refreshHelp')}
                error={pairingErrorText}
              >
                {(control) => (
                  <Textarea
                    {...control}
                    rows={3}
                    dir="ltr"
                    spellCheck={false}
                    autoCapitalize="off"
                    autoComplete="off"
                    aria-label={t('peers.detail.refreshPlaceholder')}
                    placeholder={t('peers.detail.refreshPlaceholder')}
                    value={code}
                    onChange={(event) => {
                      setCode(event.currentTarget.value)
                      setPairingTooLong(false)
                      setError((current) => (current?.field === 'pairing' ? undefined : current))
                    }}
                  />
                )}
              </Field>
              <div className={css.refreshRow}>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={
                    busy !== undefined ||
                    rowBusy ||
                    !pairing.code ||
                    (pairing.tooLong && pairingTooLong)
                  }
                  onClick={() => void refreshPairing()}
                >
                  {t(busy === 'pairing' ? 'peers.detail.verifying' : 'peers.detail.refreshSubmit')}
                </Button>
              </div>
            </div>
          </div>
        </TabPanel>
      </div>
    </Drawer>
  )
}
