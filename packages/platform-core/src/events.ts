/**
 * The frames of `/ws/events`, the one push channel of a platform host.
 *
 * The server sends one shape only. `seq` counts up from 1 on each connection,
 * so a client can tell whether it missed a frame while reconnecting.
 */
import { PlatformError } from './errors.js'

export const PLATFORM_EVENT = {
  PROPOSAL_REQUESTED: 'proposal.requested',
  PROPOSAL_DECIDED: 'proposal.decided',
  WORK_ASSIGNED: 'work.assigned',
  OBJECT_MENTIONED: 'object.mentioned',
  DOC_SUGGESTION_CREATED: 'doc.suggestion.created',
  DOC_SUGGESTION_DECIDED: 'doc.suggestion.decided',
  DOC_UPDATED: 'doc.updated',
  WORK_UPDATED: 'work.updated',
  WORK_RUN_UPDATED: 'work.run.updated',
  DRIVE_UPDATED: 'drive.updated',
  EXTERNAL_LINK_UPDATED: 'external_link.updated',
  COMMENT_CREATED: 'comment.created',
  COMMENT_UPDATED: 'comment.updated',
  INBOX_UPDATED: 'inbox.updated',
  SPACE_STATE_CHANGED: 'space.state_changed',
  FEDERATED_NOTICE: 'federated.notice',
  IM_INVITE_RECEIVED: 'im.invite.received',
  IM_HOST_EVICTION: 'im.host.eviction',
  IM_MESSAGE: 'im.message',
  LOOP_BREAKER: 'platform.loop_breaker',
} as const
export type PlatformEventType = (typeof PLATFORM_EVENT)[keyof typeof PLATFORM_EVENT]

export interface PlatformEventFrame {
  seq: number
  space_id: string
  event_type: PlatformEventType | (string & {})
  object_uri: string
  actor_id: string
  payload: Readonly<Record<string, unknown>>
  occurred_at: string
}

export type WsEventCommand =
  | { type: 'subscribe'; space_ids: string[] }
  | { type: 'unsubscribe'; space_ids: string[] }
  | { type: 'ping' }

export type WsEventReply =
  | { type: 'subscribed'; space_ids: string[] }
  | { type: 'unsubscribed'; space_ids: string[] }
  | { type: 'pong' }
  /**
   * A command was refused. `space_ids` names the ones a subscribe was refused
   * for, and `details` says what the refusal is about — where a Space that
   * has moved went, for one.
   */
  | {
      type: 'error'
      error: { code: string; message: string; details?: Readonly<Record<string, unknown>> }
      space_ids?: string[]
    }

export const WS_EVENT_MAX_FRAME_BYTES = 4 * 1024
export const WS_EVENT_MAX_SPACES_PER_COMMAND = 64

const SPACE_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a received value is an event frame the server may have sent. */
export function isPlatformEventFrame(value: unknown): value is PlatformEventFrame {
  if (!record(value)) return false
  return (
    Number.isSafeInteger(value['seq']) &&
    Number(value['seq']) >= 1 &&
    typeof value['space_id'] === 'string' &&
    typeof value['event_type'] === 'string' &&
    value['event_type'].length > 0 &&
    typeof value['object_uri'] === 'string' &&
    typeof value['actor_id'] === 'string' &&
    record(value['payload']) &&
    typeof value['occurred_at'] === 'string' &&
    Number.isFinite(Date.parse(value['occurred_at']))
  )
}

/**
 * Parses one command a client sent. Rejects anything oversized or malformed
 * before a subscription is touched.
 */
export function parseWsEventCommand(raw: string | Uint8Array): WsEventCommand {
  const bytes = typeof raw === 'string' ? Buffer.byteLength(raw) : raw.byteLength
  if (bytes > WS_EVENT_MAX_FRAME_BYTES) throw new PlatformError('payload_too_large')
  let value: unknown
  try {
    value = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'))
  } catch {
    throw PlatformError.invalid('frame', 'not_json')
  }
  if (!record(value)) throw PlatformError.invalid('frame', 'not_an_object')
  if (value['type'] === 'ping') return { type: 'ping' }
  if (value['type'] !== 'subscribe' && value['type'] !== 'unsubscribe')
    throw PlatformError.invalid('type', 'unknown_command')
  const ids = value['space_ids']
  if (
    !Array.isArray(ids) ||
    ids.length > WS_EVENT_MAX_SPACES_PER_COMMAND ||
    !ids.every((id) => typeof id === 'string' && SPACE_ID.test(id))
  )
    throw PlatformError.invalid('space_ids', 'expected_space_ids')
  return { type: value['type'], space_ids: [...new Set(ids as string[])] }
}
