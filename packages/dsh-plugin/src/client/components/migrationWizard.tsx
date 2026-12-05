import * as React from 'react'
import {
  IconPlusOutlineRegular,
  IconShieldOutlineRegular,
  IconTrashOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { CoworkerStore } from '../store.js'
import type {
  BatchMigrationPreflightView,
  BatchMigrationResultView,
  CoworkerUiState,
  EndpointAddressMappingView,
  MigrationProgressStageView,
  RoomMigrationReceiptView,
  RoomMigrationTombstoneView,
  RoomView,
} from '../types.js'
import {
  Badge,
  Button,
  CheckboxControl,
  Field,
  IconButton,
  Select,
  SwitchRow,
  TextInput,
  colors,
} from './ui.js'
import type { Translate } from './chat/shared.js'

function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return '0 B'
  if (size < 1024) return `${Math.trunc(size)} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`
  return `${(size / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

function statusTone(status: 'green' | 'yellow' | 'red'): 'success' | 'warning' | 'danger' {
  return status === 'green' ? 'success' : status === 'yellow' ? 'warning' : 'danger'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function targetMatchesNode(state: CoworkerUiState, nodeId: string): boolean {
  return state.coworkers.some(
    (coworker) =>
      coworker.nodeId === nodeId || state.peersByCoworker[coworker.id]?.nodeId === nodeId,
  )
}

function MigrationReceiptRow(props: {
  t: Translate
  state: CoworkerUiState
  actions: CoworkerStore
  preflight: BatchMigrationPreflightView | null
  receipt: RoomMigrationReceiptView
}): React.ReactElement {
  const { t, state, actions, preflight, receipt } = props
  const [jumpFailed, setJumpFailed] = React.useState(false)
  const tombstone: RoomMigrationTombstoneView | null =
    receipt.tombstone && receipt.tombstone.new_room_id
      ? receipt.tombstone
      : preflight
        ? {
            new_host_node_id: preflight.targetNodeId,
            new_host_endpoints:
              preflight.resolvedEndpoints.length > 0
                ? preflight.resolvedEndpoints
                : preflight.targetEndpoints,
            new_room_id: receipt.newRoomId || receipt.roomId,
          }
        : null
  const connected = tombstone ? targetMatchesNode(state, tombstone.new_host_node_id) : false
  return (
    <div className="cw-migration-receipt">
      <div className="cw-migration-room-head">
        <span className="cw-migration-room-name">{receipt.roomName || receipt.roomId}</span>
        <Badge tone={receipt.ok ? 'success' : 'danger'}>
          {receipt.ok ? t('migration.receipt.ok') : t('migration.receipt.failed')}
        </Badge>
      </div>
      {receipt.error ? (
        <div role="alert" style={{ color: colors.danger }}>
          {receipt.error}
        </div>
      ) : null}
      <div>{t('migration.receipt.importedMessages', { count: receipt.importedMessages })}</div>
      <div>{t('migration.receipt.cursors', { count: receipt.importedCursors })}</div>
      <div>
        {t('migration.receipt.transferredAttachments', {
          transferred: receipt.transferredAttachments,
          total: receipt.totalAttachments,
        })}
      </div>
      {receipt.failedAttachments.map((failure, index) => (
        <div key={`${failure.attachmentId}-${index}`} style={{ color: colors.danger }}>
          {t('migration.receipt.failedAttachment', {
            name: failure.filename || failure.attachmentId,
            error: failure.error,
          })}
        </div>
      ))}
      {tombstone ? (
        <div className="cw-migration-actions">
          <Button
            small
            primary
            disabled={!connected}
            onClick={() => {
              setJumpFailed(false)
              void actions
                .jumpToMigratedRoom(tombstone)
                .then((opened) => setJumpFailed(!opened))
                .catch(() => setJumpFailed(true))
            }}
          >
            {t('migration.openNewHost')}
          </Button>
          {connected ? null : (
            <span className="cw-migration-notice">{t('migration.targetNotConnected')}</span>
          )}
          {jumpFailed && connected ? (
            <span className="cw-migration-notice">{t('migration.tombstone.jumpFailed')}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/**
 * Reusable single-room / batch room-host migration wizard.
 *
 * Locked mode (inside Room Settings) fixes the source host and room and goes
 * straight to the target, endpoint mapping, preflight, and execution. Unlocked
 * mode (Settings → Batch Room Migration) adds source and multi-room selection.
 */
export function RoomMigrationWizard(props: {
  t: Translate
  state: CoworkerUiState
  actions: CoworkerStore
  lockedSourceCoworkerId?: string
  lockedRoomIds?: readonly string[]
  onCompleted?: (result: BatchMigrationResultView) => void
}): React.ReactElement {
  const { t, state, actions } = props
  const locked = Boolean(props.lockedSourceCoworkerId && (props.lockedRoomIds?.length ?? 0) > 0)
  const lockedRooms = props.lockedRoomIds ?? []
  const [sourceId, setSourceId] = React.useState(props.lockedSourceCoworkerId ?? '')
  const [targetId, setTargetId] = React.useState('')
  const [selectedRoomIds, setSelectedRoomIds] = React.useState<string[]>(
    props.lockedSourceCoworkerId ? [...lockedRooms] : [],
  )
  const [mappings, setMappings] = React.useState<EndpointAddressMappingView[]>([])
  const [probeReachability, setProbeReachability] = React.useState(true)
  const [preflight, setPreflight] = React.useState<BatchMigrationPreflightView | null>(null)
  const [preflightBusy, setPreflightBusy] = React.useState(false)
  const [pairBusy, setPairBusy] = React.useState(false)
  const [trustBusy, setTrustBusy] = React.useState(false)
  const [running, setRunning] = React.useState(false)
  const [acknowledged, setAcknowledged] = React.useState(false)
  const [result, setResult] = React.useState<BatchMigrationResultView | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const preflightRequestId = React.useRef(0)
  const preflightInputRef = React.useRef('')

  React.useEffect(() => {
    if (props.lockedSourceCoworkerId) {
      setSourceId(props.lockedSourceCoworkerId)
      return
    }
    if (sourceId && state.coworkers.some((coworker) => coworker.id === sourceId)) return
    setSourceId(
      state.activeCoworkerId ??
        state.coworkers.find((coworker) => coworker.online)?.id ??
        state.coworkers[0]?.id ??
        '',
    )
  }, [props.lockedSourceCoworkerId, sourceId, state.activeCoworkerId, state.coworkers])

  React.useEffect(() => {
    const candidates = state.coworkers.filter((coworker) => coworker.id !== sourceId)
    if (targetId && candidates.some((coworker) => coworker.id === targetId)) return
    setTargetId(candidates.find((coworker) => coworker.online)?.id ?? candidates[0]?.id ?? '')
  }, [sourceId, targetId, state.coworkers])

  React.useEffect(() => {
    if (locked) return
    const valid = new Set<string>(
      (state.details[sourceId]?.rooms ?? [])
        .filter((room) => !room.migrated_to)
        .map((room) => room.id),
    )
    setSelectedRoomIds((current) => current.filter((roomId) => valid.has(roomId)))
  }, [locked, sourceId, state.details])

  const rooms = React.useMemo<RoomView[]>(
    () => (state.details[sourceId]?.rooms ?? []).filter((room) => !room.migrated_to),
    [sourceId, state.details],
  )
  const chosenRoomIds = locked ? lockedRooms : selectedRoomIds
  const sourceCoworker = state.coworkers.find((coworker) => coworker.id === sourceId) ?? null
  const targetCoworker = state.coworkers.find((coworker) => coworker.id === targetId) ?? null
  const roomNameOf = (roomId: string): string =>
    rooms.find((room) => room.id === roomId)?.name ?? roomId
  const validMappings = mappings.filter((mapping) => mapping.from.trim() && mapping.to.trim())
  const preflightInputKey = JSON.stringify({
    sourceId,
    targetId,
    roomIds: chosenRoomIds,
    mappings: validMappings,
    probeReachability,
  })
  preflightInputRef.current = preflightInputKey

  const sourceOptions = state.coworkers.map((coworker) => ({
    value: coworker.id,
    label: `${coworker.displayName} · ${t(`status.${coworker.status}`)}`,
  }))
  const targetOptions = state.coworkers
    .filter((coworker) => coworker.id !== sourceId)
    .map((coworker) => ({
      value: coworker.id,
      label: `${coworker.displayName} · ${t(`status.${coworker.status}`)}`,
    }))

  const clearPreflight = (): void => {
    preflightRequestId.current += 1
    setPreflight(null)
    setAcknowledged(false)
  }

  const changeSource = (value: string): void => {
    setSourceId(value)
    if (!locked) setSelectedRoomIds([])
    clearPreflight()
    setResult(null)
  }

  const changeTarget = (value: string): void => {
    setTargetId(value)
    clearPreflight()
    setResult(null)
  }

  const toggleRoom = (roomId: string, next: boolean): void => {
    setSelectedRoomIds((current) =>
      next ? [...new Set([...current, roomId])] : current.filter((item) => item !== roomId),
    )
    clearPreflight()
  }

  const addMapping = (): void => {
    setMappings((current) => [...current, { from: '', to: '' }])
    clearPreflight()
  }

  const updateMapping = (index: number, patch: Partial<EndpointAddressMappingView>): void => {
    setMappings((current) =>
      current.map((mapping, position) => (position === index ? { ...mapping, ...patch } : mapping)),
    )
    clearPreflight()
  }

  const removeMapping = (index: number): void => {
    setMappings((current) => current.filter((_, position) => position !== index))
    clearPreflight()
  }

  const setProbe = (next: boolean): void => {
    setProbeReachability(next)
    clearPreflight()
  }

  const runPreflight = async (): Promise<void> => {
    if (preflightInputKey !== preflightInputRef.current) return
    if (!sourceId || !targetId || chosenRoomIds.length === 0) {
      setError(t('migration.error.required'))
      return
    }
    if (sourceId === targetId) {
      setError(t('migration.error.targetRequired'))
      return
    }
    const requestId = ++preflightRequestId.current
    setPreflightBusy(true)
    setError(null)
    setNotice(null)
    setAcknowledged(false)
    setResult(null)
    try {
      const value = await actions.preflightRoomMigration({
        sourceCoworkerId: sourceId,
        targetCoworkerId: targetId,
        roomIds: chosenRoomIds,
        ...(validMappings.length > 0 ? { addressMappings: validMappings } : {}),
        probeReachability,
      })
      if (
        requestId === preflightRequestId.current &&
        preflightInputKey === preflightInputRef.current
      ) {
        setPreflight(value)
      }
    } catch (failure) {
      if (
        requestId === preflightRequestId.current &&
        preflightInputKey === preflightInputRef.current
      ) {
        setError(errorMessage(failure))
      }
    } finally {
      if (requestId === preflightRequestId.current) setPreflightBusy(false)
    }
  }

  const pairOwned = async (): Promise<void> => {
    if (!preflight || pairBusy) return
    setPairBusy(true)
    setError(null)
    setNotice(null)
    try {
      const coworkerIds = [...new Set(preflight.ownedPairsToTrust.map((pair) => pair.coworkerAId))]
      await actions.pairOwnedForMigration(preflight.targetCoworkerId, coworkerIds)
      await runPreflight()
      setNotice(t('migration.pairOwnedDone'))
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setPairBusy(false)
    }
  }

  const requestThirdParty = async (): Promise<void> => {
    if (!preflight || trustBusy) return
    setTrustBusy(true)
    setError(null)
    setNotice(null)
    try {
      let sent = 0
      for (const peer of preflight.thirdPartyPeersToRequest) {
        for (const roomId of peer.roomIds) {
          await actions.requestPeerMigrationTrust({
            sourceCoworkerId: preflight.sourceCoworkerId,
            targetCoworkerId: preflight.targetCoworkerId,
            roomId,
            peerNodeIds: [peer.peerNodeId],
            ...(validMappings.length > 0 ? { addressMappings: validMappings } : {}),
          })
          sent += 1
        }
      }
      setNotice(t('migration.thirdPartySent', { count: sent }))
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setTrustBusy(false)
    }
  }

  const execute = async (): Promise<void> => {
    if (!preflight || running) return
    if (preflight.overallStatus === 'red' && !acknowledged) return
    setRunning(true)
    setError(null)
    setNotice(null)
    setResult(null)
    try {
      const value = await actions.executeRoomMigration({
        sourceCoworkerId: preflight.sourceCoworkerId,
        targetCoworkerId: preflight.targetCoworkerId,
        roomIds: preflight.rooms.map((room) => room.roomId),
        ...(validMappings.length > 0 ? { addressMappings: validMappings } : {}),
      })
      setResult(value)
      props.onCompleted?.(value)
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setRunning(false)
    }
  }

  const progress = state.migrationProgress
  const progressStage: MigrationProgressStageView | null = progress?.stage ?? null
  const riskBlocked = preflight?.overallStatus === 'red' && !acknowledged
  const canExecute =
    Boolean(preflight) && chosenRoomIds.length > 0 && !running && !preflightBusy && !riskBlocked

  return (
    <div className="cw-migration-wizard">
      {locked ? (
        <div className="cw-migration-stats">
          <span>
            {t('migration.lockedHost', { host: sourceCoworker?.displayName ?? sourceId })}
          </span>
          <span>
            {t('migration.lockedRoom', {
              room: chosenRoomIds.map(roomNameOf).join(', '),
            })}
          </span>
        </div>
      ) : (
        <Field label={t('migration.sourceHost')}>
          <Select
            value={sourceId}
            ariaLabel={t('migration.sourceHost')}
            options={sourceOptions}
            onChange={changeSource}
          />
        </Field>
      )}

      {!locked ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 12, flex: 1, minWidth: 120 }}>{t('migration.rooms')}</strong>
            <Button
              small
              variant="ghost"
              disabled={rooms.length === 0}
              onClick={() => {
                setSelectedRoomIds(rooms.map((room) => room.id))
                clearPreflight()
              }}
            >
              {t('migration.selectAll')}
            </Button>
            <Button
              small
              variant="ghost"
              disabled={selectedRoomIds.length === 0}
              onClick={() => {
                setSelectedRoomIds([])
                clearPreflight()
              }}
            >
              {t('migration.clearSelection')}
            </Button>
          </div>
          {rooms.length === 0 ? (
            <div className="cw-migration-notice">{t('migration.noRooms')}</div>
          ) : (
            rooms.map((room) => (
              <CheckboxControl
                key={room.id}
                checked={selectedRoomIds.includes(room.id)}
                label={room.name || room.id}
                onChange={(next) => toggleRoom(room.id, next)}
              />
            ))
          )}
        </div>
      ) : null}

      <Field label={t('migration.targetHost')}>
        <Select
          value={targetId}
          ariaLabel={t('migration.targetHost')}
          options={targetOptions}
          disabled={targetOptions.length === 0}
          onChange={changeTarget}
        />
      </Field>
      {targetOptions.length === 0 ? (
        <div className="cw-migration-notice">{t('migration.noTarget')}</div>
      ) : null}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <strong style={{ fontSize: 12 }}>{t('migration.addressMappingTitle')}</strong>
        <div className="cw-migration-notice">{t('migration.addressMappingHint')}</div>
        {mappings.map((mapping, index) => (
          <div key={`mapping-${index}`} className="cw-migration-mapping-row">
            <TextInput
              value={mapping.from}
              aria-label={t('migration.addressMappingFrom')}
              placeholder={t('migration.addressMappingFromPlaceholder')}
              onChange={(event) => updateMapping(index, { from: event.target.value })}
            />
            <span className="cw-migration-mapping-arrow">→</span>
            <TextInput
              value={mapping.to}
              aria-label={t('migration.addressMappingTo')}
              placeholder={t('migration.addressMappingToPlaceholder')}
              onChange={(event) => updateMapping(index, { to: event.target.value })}
            />
            <IconButton
              title={t('migration.addressMappingRemove')}
              onClick={() => removeMapping(index)}
            >
              <IconTrashOutlineRegular size={14} />
            </IconButton>
          </div>
        ))}
        <div>
          <Button small icon={<IconPlusOutlineRegular size={14} />} onClick={addMapping}>
            {t('migration.addressMappingAdd')}
          </Button>
        </div>
      </div>

      <SwitchRow
        label={t('migration.probeReachability')}
        description={t('migration.probeReachabilityHint')}
        checked={probeReachability}
        onChange={setProbe}
        bordered={false}
      />

      <div className="cw-migration-actions">
        <Button
          primary
          disabled={preflightBusy || !sourceId || !targetId || chosenRoomIds.length === 0}
          icon={<IconShieldOutlineRegular size={14} />}
          onClick={() => void runPreflight()}
        >
          {preflightBusy ? t('migration.preflightRunning') : t('migration.preflight')}
        </Button>
        {targetCoworker ? (
          <span className="cw-migration-notice">
            {t('migration.targetHint', { host: targetCoworker.displayName })}
          </span>
        ) : null}
      </div>

      {error ? (
        <div role="alert" style={{ color: colors.danger, fontSize: 12 }}>
          {error}
        </div>
      ) : null}
      {notice ? (
        <div role="status" style={{ color: colors.success, fontSize: 12 }}>
          {notice}
        </div>
      ) : null}

      {preflight ? (
        <section className="cw-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div className="cw-migration-room-head">
            <strong style={{ fontSize: 12, flex: 1, minWidth: 120 }}>
              {t('migration.preflightTitle')}
            </strong>
            <Badge tone={statusTone(preflight.overallStatus)}>
              {t(`migration.status.${preflight.overallStatus}`)}
            </Badge>
          </div>
          <div className="cw-migration-stats">
            <span>{t('migration.stats.rooms', { count: preflight.rooms.length })}</span>
            <span>{t('migration.stats.messages', { count: preflight.totalMessages })}</span>
            <span>{t('migration.stats.attachments', { count: preflight.totalAttachments })}</span>
            <span>
              {t('migration.stats.bytes', { bytes: formatBytes(preflight.totalAttachmentBytes) })}
            </span>
          </div>

          {preflight.rooms.map((room) => (
            <div key={room.roomId} className="cw-migration-room">
              <div className="cw-migration-room-head">
                <span className="cw-migration-room-name">{room.roomName || room.roomId}</span>
                <Badge tone={statusTone(room.status)}>{t(`migration.status.${room.status}`)}</Badge>
              </div>
              {room.participants.length === 0 ? (
                <div className="cw-migration-notice">{t('migration.member.none')}</div>
              ) : (
                room.participants.map((member) => (
                  <div
                    key={`${room.roomId}-${member.member_id}`}
                    className="cw-migration-member-row"
                  >
                    <span>{member.display_name || member.member_name || member.member_id}</span>
                    <Badge
                      tone={
                        member.status === 'reachable'
                          ? 'success'
                          : member.status === 'missing_trust'
                            ? 'warning'
                            : 'danger'
                      }
                    >
                      {t(`migration.member.${member.status}`)}
                    </Badge>
                    <span>{t('migration.memberReason', { reason: member.reason_code })}</span>
                  </div>
                ))
              )}
            </div>
          ))}

          {preflight.ownedPairsToTrust.length > 0 ? (
            <div className="cw-migration-actions">
              <Button small primary disabled={pairBusy} onClick={() => void pairOwned()}>
                {t('migration.pairOwned')}
              </Button>
              <span className="cw-migration-notice">
                {preflight.ownedPairsToTrust
                  .map((pair) => `${pair.labelA} ↔ ${pair.labelB}`)
                  .join(', ')}
              </span>
            </div>
          ) : null}

          {preflight.thirdPartyPeersToRequest.length > 0 ? (
            <div className="cw-migration-actions">
              <Button small disabled={trustBusy} onClick={() => void requestThirdParty()}>
                {t('migration.requestThirdParty')}
              </Button>
              <span className="cw-migration-notice">
                {preflight.thirdPartyPeersToRequest
                  .map((peer) => `${peer.displayName} (${peer.peerNodeId})`)
                  .join(', ')}
              </span>
              <span className="cw-migration-notice">{t('migration.thirdPartyConsentHint')}</span>
            </div>
          ) : null}

          {preflight.overallStatus === 'red' ? (
            <div role="alert" style={{ color: colors.danger, fontSize: 11 }}>
              {t('migration.redWarning')}
            </div>
          ) : null}
          {preflight.overallStatus === 'red' ? (
            <CheckboxControl
              checked={acknowledged}
              label={t('migration.acknowledgeRisk')}
              onChange={setAcknowledged}
            />
          ) : null}

          <div className="cw-migration-actions">
            <Button primary disabled={!canExecute} onClick={() => void execute()}>
              {running
                ? t('migration.running')
                : t('migration.start', { count: chosenRoomIds.length })}
            </Button>
          </div>

          {running && progress ? (
            <div className="cw-migration-progress" role="status">
              <div>
                {t('migration.progress.room', {
                  current: (progress.roomIndex ?? 0) + 1,
                  total: progress.totalRooms ?? chosenRoomIds.length,
                })}
              </div>
              {progress.roomName ? (
                <div>{t('migration.progress.currentRoom', { room: progress.roomName })}</div>
              ) : null}
              {progressStage ? <div>{t(`migration.progress.stage.${progressStage}`)}</div> : null}
              {progressStage === 'attachments' ? (
                <div>
                  {t('migration.progress.attachments', {
                    transferred: progress.transferredAttachments ?? 0,
                    total: progress.totalAttachments ?? 0,
                  })}
                </div>
              ) : null}
              {progress.error ? <div style={{ color: colors.danger }}>{progress.error}</div> : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {result ? (
        <section className="cw-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <strong style={{ fontSize: 12 }}>{t('migration.receipt.title')}</strong>
          {result.receipts.map((receipt) => (
            <MigrationReceiptRow
              key={receipt.roomId}
              t={t}
              state={state}
              actions={actions}
              preflight={preflight}
              receipt={receipt}
            />
          ))}
        </section>
      ) : null}
    </div>
  )
}
