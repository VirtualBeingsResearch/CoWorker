/**
 * Provider-neutral attention contracts. Phase 5's `NeuralAttentionScorer` only
 * has to implement `AttentionScorer`; the mailbox, router, controller, and HTTP
 * surfaces consume these types rather than the heuristic implementation.
 */

export type AttentionRoute = 'immediate' | 'digest' | 'badge'

export type AttentionMode = 'immediate' | 'digest' | 'badge' | 'mention_or_badge'

export type SleepState = 'idle' | 'waiting'

export type SleepTransitionSource = 'sleep_tool' | 'rest' | 'pause'

export type SleepExitOutcome = 'woken' | 'timeout' | 'aborted' | 'resumed'

export type SleepTransitionEvent =
  | { kind: 'enter'; state: SleepState; source: SleepTransitionSource }
  | {
      kind: 'exit'
      previousState: SleepState
      outcome: SleepExitOutcome
      source: SleepTransitionSource
    }

export type AttentionFeedbackVerdict =
  'false_positive' | 'helpful' | 'missed_urgent' | 'ok_deferred'

export interface AttentionAttribution {
  factor: string
  delta: number
  detail: string
}

export interface AttentionInput {
  event_id: string
  owner_id: string
  channel_key: string
  channel_label: string
  speaker_kind: string
  speaker_id: string
  speaker_name: string
  person_id?: string
  content: string
  is_mention: boolean
  is_direct: boolean
  is_system_alert: boolean
  owner_is_sleeping: boolean
  owner_sleep_state?: SleepState | null
  owner_active_tasks: string[]
  unread_count: number
  oldest_unread_age_seconds: number
  recent_burst_count: number
}

export interface AttentionDecision {
  event_id: string
  salience: number
  route: AttentionRoute
  reasons: AttentionAttribution[]
  locked_by_l0: boolean
}

export interface AttentionFeedback {
  verdict: AttentionFeedbackVerdict
  note?: string
}

export interface AttentionFeedbackSample {
  event_id: string
  verdict: AttentionFeedbackVerdict
  note: string
  at: string
  channel_key: string
  sender_id: string
}

export interface AttentionFeedbackStats {
  false_positive: number
  helpful: number
  missed_urgent: number
  ok_deferred: number
  recent_samples: AttentionFeedbackSample[]
}

export interface AttentionDecisionRecord {
  decision: AttentionDecision
  input: AttentionInput
  at: string
  feedback?: {
    verdict: AttentionFeedbackVerdict
    note: string
    at: string
  }
}

/** One rollback target retained by a scorer (bounded to the newest 20). */
export interface AttentionPolicySnapshot {
  version: number
  updated_at: string
  l0_locks: Record<string, { mode: AttentionMode; reason?: string }>
  channel_defaults: Record<string, AttentionMode>
  sender_weights: Record<string, number>
  channel_weights: Record<string, number>
  active_focus: string[]
  rules: AttentionRule[]
}

export interface AttentionRule {
  id: string
  kind: 'keyword' | 'sender' | 'channel'
  pattern: string
  /** Salience adjustment, clamped to [-0.3, 0.3]. */
  delta?: number
  route?: AttentionRoute
  enabled?: boolean
}

export interface AttentionInspection {
  owner_id: string
  version: number
  updated_at: string
  l0_locks: Record<string, { mode: AttentionMode; reason?: string }>
  channel_defaults: Record<string, AttentionMode>
  sender_weights: Record<string, number>
  channel_weights: Record<string, number>
  active_focus: string[]
  rules: AttentionRule[]
  history_versions: number[]
  feedback_stats: AttentionFeedbackStats
  recent_decisions: AttentionDecisionRecord[]
}

export interface AttentionScorer {
  score(input: AttentionInput): AttentionDecision
  learn(eventId: string, feedback: AttentionFeedbackVerdict | AttentionFeedback): void
  inspect(): AttentionInspection
  rollback?(version: number): void
}

export function isSleepState(value: unknown): value is SleepState {
  return value === 'idle' || value === 'waiting'
}

export function isAttentionMode(value: unknown): value is AttentionMode {
  return (
    value === 'immediate' || value === 'digest' || value === 'badge' || value === 'mention_or_badge'
  )
}

export function isAttentionRoute(value: unknown): value is AttentionRoute {
  return value === 'immediate' || value === 'digest' || value === 'badge'
}

export function isAttentionFeedbackVerdict(value: unknown): value is AttentionFeedbackVerdict {
  return (
    value === 'false_positive' ||
    value === 'helpful' ||
    value === 'missed_urgent' ||
    value === 'ok_deferred'
  )
}

export function routeForMode(mode: AttentionMode, isMention: boolean): AttentionRoute {
  if (mode === 'mention_or_badge') return isMention ? 'immediate' : 'badge'
  return mode
}

export function routeRank(route: AttentionRoute): number {
  if (route === 'immediate') return 2
  if (route === 'digest') return 1
  return 0
}
