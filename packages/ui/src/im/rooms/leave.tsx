import { useState } from 'react'
import { roomClass } from './classes.js'
import { leaveConfirmKey } from './confirmKeys.js'
import { Confirm } from './ui.js'
import {
  type RoomAction,
  type RoomOutcome,
  type RoomPeer,
  type RoomTranslate,
  type RoomView,
} from './types.js'

export function leaveActionOf(room: Pick<RoomView, 'kind'>): string {
  return room.kind === 'space' ? 'space.leave' : 'room.leave'
}

/** A leave outcome the caller's own intent is settled by (accepted, converged). */
function leaveConverged(outcome: RoomOutcome | undefined): boolean {
  if (!outcome) return false
  if (outcome.error_code) return false
  return ![
    'pending',
    'pending_join',
    'queued',
    'rejected',
    'expired',
    'failed',
    'revoked',
  ].includes(String(outcome.status ?? ''))
}

/** Any leave failure except "transfer ownership first", which is actionable. */
function leaveNeedsFallback(outcome: RoomOutcome | undefined): boolean {
  if (!outcome || outcome.error_code === 'transfer_owner_first') return false
  return !leaveConverged(outcome)
}

/**
 * The unified leave control for locally and remotely hosted rooms.
 *
 * Locally hosted rooms keep the plain leave flow. A remote-hosted room whose
 * host is unbound, disabled, rejecting this node, or archived offers local
 * removal directly; a reachable host first gets the normal leave, and any
 * failure other than `transfer_owner_first` reveals the local-removal escape
 * hatch so the member is never wedged by an unreachable host.
 */
export function RoomLeaveAction({
  room,
  action,
  t,
  peers,
  localActor,
}: {
  room: RoomView
  action: RoomAction
  t: RoomTranslate
  peers: readonly RoomPeer[]
  localActor: { nodeId: string }
}) {
  const remote = room.host_node_id !== localActor.nodeId
  const hostPeer = peers.find((peer) => peer.nodeId === room.host_node_id)
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<RoomOutcome>()
  if (!remote && room.archived) return null
  const directRemoval =
    remote &&
    (room.archived === true ||
      !hostPeer ||
      hostPeer.enabled === false ||
      hostPeer.health?.lastError === 'unauthorized')
  const run = (params: Record<string, unknown>) => {
    if (busy) return
    setBusy(true)
    void (async () => {
      try {
        const result = await action(leaveActionOf(room), params)
        // A surrounding operation wrapper can swallow a rejection into
        // `undefined`; treat that as a failure so the escape hatch appears.
        setOutcome(result ?? { status: 'rejected' })
      } catch (failure) {
        const code =
          failure &&
          typeof failure === 'object' &&
          'code' in failure &&
          typeof failure.code === 'string'
            ? failure.code
            : 'unavailable'
        setOutcome({ status: 'rejected', error_code: code })
      } finally {
        setBusy(false)
      }
    })()
  }
  const consequences = [
    room.kind === 'space' ? t('rooms.leave.removeLocalSpace') : '',
    room.role === 'owner' && room.member_count > 1 ? t('rooms.leave.removeLocalOwner') : '',
  ]
    .filter(Boolean)
    .join(' ')
  if (directRemoval) {
    const reason = !hostPeer
      ? t('rooms.leave.removeLocalReason.unbound')
      : hostPeer.enabled === false
        ? t('rooms.leave.removeLocalReason.disabled')
        : hostPeer.health?.lastError === 'unauthorized'
          ? t('rooms.leave.removeLocalReason.unauthorized')
          : t('rooms.leave.removeLocalReason.archived')
    const question = [
      t('rooms.leave.removeLocalConfirm', { room: room.name, reason }),
      consequences,
    ]
      .filter(Boolean)
      .join(' ')
    return (
      <Confirm
        destructive
        label={t('rooms.leave.removeLocal')}
        question={question}
        t={t}
        pending={busy}
        action={() => run({ force_local: true })}
      />
    )
  }
  const fallback = remote && leaveNeedsFallback(outcome)
  return (
    <div className={roomClass('cwr-stack')}>
      <Confirm
        destructive
        label={t('rooms.settings.leave')}
        question={t(leaveConfirmKey(room))}
        t={t}
        pending={busy}
        action={() => run({})}
      />
      {fallback && (
        <Confirm
          destructive
          label={t('rooms.leave.forceLocal')}
          question={[t('rooms.leave.forceLocalConfirm', { room: room.name }), consequences]
            .filter(Boolean)
            .join(' ')}
          t={t}
          pending={busy}
          action={() => run({ force_local: true })}
        />
      )}
    </div>
  )
}
