import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { tr } from '@coworker/i18n'
import { atomicWriteJsonSync, readJsonFileSync } from '../jsonPersistence.js'
import { getLogger } from '../logger.js'
import {
  isAttentionFeedbackVerdict,
  isAttentionMode,
  isAttentionRoute,
  routeForMode,
  routeRank,
  type AttentionAttribution,
  type AttentionDecision,
  type AttentionDecisionRecord,
  type AttentionFeedback,
  type AttentionFeedbackSample,
  type AttentionFeedbackStats,
  type AttentionFeedbackVerdict,
  type AttentionInspection,
  type AttentionInput,
  type AttentionMode,
  type AttentionPolicySnapshot,
  type AttentionRoute,
  type AttentionRule,
  type AttentionScorer,
} from './types.js'

const log = getLogger('core.attention.scorer')

const WEIGHT_MIN = -0.5
const WEIGHT_MAX = 0.5
const RULE_DELTA_MAX = 0.3
const HISTORY_LIMIT = 20
const RECENT_DECISION_LIMIT = 50
const FEEDBACK_SAMPLE_LIMIT = 20
const SALIENCE_IMMEDIATE = 0.56
const SALIENCE_DIGEST = 0.32

export interface AttentionRuleInput {
  id?: string
  kind: 'keyword' | 'sender' | 'channel'
  pattern: string
  delta?: number
  route?: AttentionRoute
  enabled?: boolean
}

export interface HeuristicAttentionScorerOptions {
  ownerId: string
  dataDir?: string
  policyPath?: string
  now?: () => Date
  /** Publishes a changed inspection for `attention.updated` SSE events. */
  onPolicyChange?: (inspection: AttentionInspection) => void
}

interface PersistedAttentionPolicy {
  version: number
  updated_at: string
  l0_locks: Record<string, { mode: AttentionMode; reason?: string }>
  channel_defaults: Record<string, AttentionMode>
  sender_weights: Record<string, number>
  channel_weights: Record<string, number>
  active_focus: string[]
  rules: AttentionRule[]
  history: AttentionPolicySnapshot[]
  feedback_stats: AttentionFeedbackStats
}

interface MutableAttentionPolicy extends Omit<PersistedAttentionPolicy, 'history'> {
  recent_decisions: AttentionDecisionRecord[]
}

/** `<dataDir>/attention/policy.json` (main) or `<dataDir>/sprites/<id>/attention/policy.json`. */
export function attentionPolicyPath(dataDir: string, ownerId: string): string {
  const root = path.resolve(dataDir)
  if (ownerId === 'main') return path.join(root, 'attention', 'policy.json')
  const match = /^sprite:([a-z0-9][a-z0-9_-]{0,47})$/.exec(ownerId)
  if (!match) throw new Error(`invalid attention owner: ${ownerId}`)
  return path.join(root, 'sprites', match[1]!, 'attention', 'policy.json')
}

function nowIso(now: () => Date): string {
  return now().toISOString()
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function finiteNumber(value: unknown, fallback = 0): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function normalizeWeight(value: unknown): number {
  return clamp(finiteNumber(value), WEIGHT_MIN, WEIGHT_MAX)
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

function normalizeModeRecord(value: unknown): Record<string, AttentionMode> {
  const out: Record<string, AttentionMode> = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [key, mode] of Object.entries(value as Record<string, unknown>)) {
    const channel = key.trim()
    if (channel && isAttentionMode(mode)) out[channel] = mode
  }
  return out
}

function normalizeLockRecord(
  value: unknown,
): Record<string, { mode: AttentionMode; reason?: string }> {
  const out: Record<string, { mode: AttentionMode; reason?: string }> = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const channel = key.trim()
    if (!channel || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const record = raw as Record<string, unknown>
    if (!isAttentionMode(record['mode'])) continue
    const reason = typeof record['reason'] === 'string' ? record['reason'].trim() : ''
    out[channel] = { mode: record['mode'], ...(reason ? { reason } : {}) }
  }
  return out
}

function normalizeWeightRecord(value: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [key, weight] of Object.entries(value as Record<string, unknown>)) {
    const id = key.trim()
    if (!id) continue
    out[id] = normalizeWeight(weight)
  }
  return out
}

function normalizeRule(raw: unknown): AttentionRule | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const kind =
    record['kind'] === 'keyword' || record['kind'] === 'sender' || record['kind'] === 'channel'
      ? record['kind']
      : null
  const pattern = typeof record['pattern'] === 'string' ? record['pattern'].trim() : ''
  if (!kind || !pattern) return null
  const id =
    typeof record['id'] === 'string' && record['id'].trim()
      ? record['id'].trim()
      : `rule_${randomBytes(4).toString('hex')}`
  const delta = clamp(finiteNumber(record['delta']), -RULE_DELTA_MAX, RULE_DELTA_MAX)
  const route = isAttentionRoute(record['route']) ? record['route'] : undefined
  return {
    id,
    kind,
    pattern,
    ...(record['delta'] !== undefined || delta !== 0 ? { delta } : {}),
    ...(route ? { route } : {}),
    ...(record['enabled'] === false ? { enabled: false } : {}),
  }
}

function normalizeRules(value: unknown): AttentionRule[] {
  if (!Array.isArray(value)) return []
  const rules: AttentionRule[] = []
  const seen = new Set<string>()
  for (const raw of value) {
    const rule = normalizeRule(raw)
    if (!rule || seen.has(rule.id)) continue
    seen.add(rule.id)
    rules.push(rule)
  }
  return rules
}

function emptyFeedbackStats(): AttentionFeedbackStats {
  return {
    false_positive: 0,
    helpful: 0,
    missed_urgent: 0,
    ok_deferred: 0,
    recent_samples: [],
  }
}

function normalizeSample(raw: unknown): AttentionFeedbackSample | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (!isAttentionFeedbackVerdict(record['verdict'])) return null
  const eventId = typeof record['event_id'] === 'string' ? record['event_id'].trim() : ''
  if (!eventId) return null
  return {
    event_id: eventId,
    verdict: record['verdict'],
    note: typeof record['note'] === 'string' ? record['note'] : '',
    at: typeof record['at'] === 'string' ? record['at'] : new Date().toISOString(),
    channel_key: typeof record['channel_key'] === 'string' ? record['channel_key'] : '',
    sender_id: typeof record['sender_id'] === 'string' ? record['sender_id'] : '',
  }
}

function normalizeFeedbackStats(raw: unknown): AttentionFeedbackStats {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyFeedbackStats()
  const record = raw as Record<string, unknown>
  const samples = Array.isArray(record['recent_samples'])
    ? record['recent_samples']
        .map(normalizeSample)
        .filter((sample): sample is AttentionFeedbackSample => sample !== null)
        .slice(-FEEDBACK_SAMPLE_LIMIT)
    : []
  return {
    false_positive: Math.max(0, Math.trunc(finiteNumber(record['false_positive']))),
    helpful: Math.max(0, Math.trunc(finiteNumber(record['helpful']))),
    missed_urgent: Math.max(0, Math.trunc(finiteNumber(record['missed_urgent']))),
    ok_deferred: Math.max(0, Math.trunc(finiteNumber(record['ok_deferred']))),
    recent_samples: samples,
  }
}

function snapshotFromPolicy(
  policy: MutableAttentionPolicy | AttentionPolicySnapshot,
): AttentionPolicySnapshot {
  return {
    version: policy.version,
    updated_at: policy.updated_at,
    l0_locks: { ...policy.l0_locks },
    channel_defaults: { ...policy.channel_defaults },
    sender_weights: { ...policy.sender_weights },
    channel_weights: { ...policy.channel_weights },
    active_focus: [...policy.active_focus],
    rules: policy.rules.map((rule) => ({ ...rule })),
  }
}

function normalizeSnapshot(raw: unknown): AttentionPolicySnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const version = Math.max(1, Math.trunc(finiteNumber(record['version'], 1)))
  return {
    version,
    updated_at:
      typeof record['updated_at'] === 'string' ? record['updated_at'] : new Date().toISOString(),
    l0_locks: normalizeLockRecord(record['l0_locks']),
    channel_defaults: normalizeModeRecord(record['channel_defaults']),
    sender_weights: normalizeWeightRecord(record['sender_weights']),
    channel_weights: normalizeWeightRecord(record['channel_weights']),
    active_focus: stringList(record['active_focus']),
    rules: normalizeRules(record['rules']),
  }
}

function normalizePersistedPolicy(
  raw: unknown,
  ownerId: string,
  now: () => Date,
): PersistedAttentionPolicy | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const version = Math.max(1, Math.trunc(finiteNumber(record['version'], 1)))
  const updatedAt =
    typeof record['updated_at'] === 'string' && record['updated_at']
      ? record['updated_at']
      : nowIso(now)
  const history = Array.isArray(record['history'])
    ? record['history']
        .map(normalizeSnapshot)
        .filter((snapshot): snapshot is AttentionPolicySnapshot => snapshot !== null)
        .slice(-HISTORY_LIMIT)
    : []
  const policy: PersistedAttentionPolicy = {
    version,
    updated_at: updatedAt,
    l0_locks: normalizeLockRecord(record['l0_locks']),
    channel_defaults: normalizeModeRecord(record['channel_defaults']),
    sender_weights: normalizeWeightRecord(record['sender_weights']),
    channel_weights: normalizeWeightRecord(record['channel_weights']),
    active_focus: stringList(record['active_focus']),
    rules: normalizeRules(record['rules']),
    history,
    feedback_stats: normalizeFeedbackStats(record['feedback_stats']),
  }
  if (policy.history.length === 0 || policy.history.at(-1)?.version !== policy.version) {
    policy.history.push(snapshotFromPolicy(policy))
    policy.history = policy.history.slice(-HISTORY_LIMIT)
  }
  if (ownerId.startsWith('sprite:') && !/^sprite:[a-z0-9][a-z0-9_-]{0,47}$/.test(ownerId)) {
    throw new Error(`invalid attention owner: ${ownerId}`)
  }
  return policy
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function wildcardMatch(pattern: string, value: string): boolean {
  const expression = pattern
    .split('*')
    .map((part) => escapeRegExp(part))
    .join('.*')
  try {
    return new RegExp(`^${expression}$`, 'i').test(value)
  } catch {
    return pattern.toLowerCase() === value.toLowerCase()
  }
}

function ruleMatches(rule: AttentionRule, input: AttentionInput): boolean {
  if (rule.enabled === false) return false
  if (rule.kind === 'keyword')
    return input.content.toLowerCase().includes(rule.pattern.toLowerCase())
  if (rule.kind === 'sender') {
    return (
      wildcardMatch(rule.pattern, input.speaker_id) ||
      (Boolean(input.person_id) && wildcardMatch(rule.pattern, input.person_id!)) ||
      wildcardMatch(rule.pattern, input.speaker_name)
    )
  }
  return wildcardMatch(rule.pattern, input.channel_key)
}

function routeFromSalience(salience: number): AttentionRoute {
  if (salience >= SALIENCE_IMMEDIATE) return 'immediate'
  if (salience >= SALIENCE_DIGEST) return 'digest'
  return 'badge'
}

function modeDetailKey(mode: AttentionMode): string {
  return `attention.reason.base_${mode}`
}

/**
 * Phase 3 engineering attention scorer. L0 locks are human-owned and always
 * consulted before L1. L1 fuses channel/sender history, soft rules, active
 * focus (the cocktail-party effect), burst damping, and unread warming into a
 * salience score. Feedback only nudges sender and channel weights inside
 * bounded steps, so a few complaints can never silence an owner.
 */
export class HeuristicAttentionScorer implements AttentionScorer {
  readonly ownerId: string
  readonly policyPath: string
  private readonly now: () => Date
  private readonly onPolicyChange: ((inspection: AttentionInspection) => void) | null
  private policy: MutableAttentionPolicy
  private history: AttentionPolicySnapshot[]
  private recentDecisions: AttentionDecisionRecord[] = []

  constructor(options: HeuristicAttentionScorerOptions) {
    this.ownerId = options.ownerId.trim()
    if (this.ownerId !== 'main' && !/^sprite:[a-z0-9][a-z0-9_-]{0,47}$/.test(this.ownerId)) {
      throw new Error(`invalid attention owner: ${this.ownerId}`)
    }
    this.now = options.now ?? (() => new Date())
    this.onPolicyChange = options.onPolicyChange ?? null
    const resolvedPath = options.policyPath?.trim()
      ? path.resolve(options.policyPath)
      : options.dataDir?.trim()
        ? attentionPolicyPath(options.dataDir, this.ownerId)
        : (() => {
            throw new Error('HeuristicAttentionScorer requires dataDir or policyPath')
          })()
    this.policyPath = resolvedPath
    mkdirSync(path.dirname(this.policyPath), { recursive: true })
    const loaded = normalizePersistedPolicy(
      readJsonFileSync<unknown>(this.policyPath),
      this.ownerId,
      this.now,
    )
    if (loaded) {
      this.history = loaded.history
      this.policy = {
        ...loaded,
        recent_decisions: [],
      }
    } else {
      if (readJsonFileSync<unknown>(this.policyPath) !== null) {
        log.warn(`Ignoring unreadable attention policy at ${this.policyPath}`)
      }
      const createdAt = nowIso(this.now)
      this.policy = {
        version: 1,
        updated_at: createdAt,
        l0_locks: {},
        channel_defaults: {},
        sender_weights: {},
        channel_weights: {},
        active_focus: [],
        rules: [],
        recent_decisions: [],
        feedback_stats: emptyFeedbackStats(),
      }
      this.history = [snapshotFromPolicy(this.policy)]
      this.persist()
    }
  }

  private persist(): void {
    const persisted: PersistedAttentionPolicy = {
      version: this.policy.version,
      updated_at: this.policy.updated_at,
      l0_locks: this.policy.l0_locks,
      channel_defaults: this.policy.channel_defaults,
      sender_weights: this.policy.sender_weights,
      channel_weights: this.policy.channel_weights,
      active_focus: this.policy.active_focus,
      rules: this.policy.rules,
      history: this.history,
      feedback_stats: this.policy.feedback_stats,
    }
    atomicWriteJsonSync(this.policyPath, persisted)
  }

  private commit(): AttentionInspection {
    this.policy.version += 1
    this.policy.updated_at = nowIso(this.now)
    this.history.push(snapshotFromPolicy(this.policy))
    this.history = this.history.slice(-HISTORY_LIMIT)
    this.persist()
    const inspection = this.inspect()
    this.onPolicyChange?.(inspection)
    return inspection
  }

  private channelDefault(channelKey: string): AttentionMode {
    const exact = this.policy.channel_defaults[channelKey]
    if (exact) return exact
    let best: { mode: AttentionMode; length: number } | null = null
    for (const [pattern, mode] of Object.entries(this.policy.channel_defaults)) {
      if (!pattern.includes('*') || !wildcardMatch(pattern, channelKey)) continue
      const length = pattern.replaceAll('*', '').length
      if (!best || length > best.length) best = { mode, length }
    }
    return best?.mode ?? (channelKey.startsWith('platform:') ? 'badge' : 'immediate')
  }

  score(input: AttentionInput): AttentionDecision {
    const reasons: AttentionAttribution[] = []
    const lock = this.policy.l0_locks[input.channel_key]
    let salience: number
    let route: AttentionRoute
    const lockedByL0 = Boolean(lock)

    if (lock) {
      salience = lock.mode === 'immediate' ? 0.92 : lock.mode === 'digest' ? 0.5 : 0.18
      route = routeForMode(lock.mode, input.is_mention)
      reasons.push({
        factor: 'l0_lock',
        delta: 0,
        detail: tr('attention.reason.l0_lock', {
          channel: input.channel_key,
          mode: lock.mode,
        }),
      })
      if (input.is_system_alert || input.is_mention) {
        route = 'immediate'
        salience = Math.max(salience, 0.92)
        reasons.push({
          factor: 'l0_hard_immediate',
          delta: 0.2,
          detail: tr('attention.reason.l0_hard_immediate'),
        })
      }
    } else if (input.is_system_alert || input.is_mention) {
      salience = 0.9
      route = 'immediate'
      reasons.push({
        factor: input.is_system_alert ? 'system_alert' : 'mention',
        delta: 0.7,
        detail: tr(
          input.is_system_alert ? 'attention.reason.system_alert' : 'attention.reason.mention',
        ),
      })
    } else {
      const baseMode = this.channelDefault(input.channel_key)
      const baseSalience =
        baseMode === 'immediate'
          ? 0.7
          : baseMode === 'digest'
            ? 0.42
            : baseMode === 'mention_or_badge'
              ? 0.14
              : 0.12
      salience = baseSalience
      reasons.push({
        factor: `base_${baseMode}`,
        delta: baseSalience,
        detail: tr(modeDetailKey(baseMode)),
      })

      if (input.is_direct) {
        salience += 0.14
        reasons.push({
          factor: 'direct',
          delta: 0.14,
          detail: tr('attention.reason.direct'),
        })
      }

      const senderWeight = normalizeWeight(this.policy.sender_weights[input.speaker_id] ?? 0)
      if (senderWeight !== 0) {
        salience += senderWeight
        reasons.push({
          factor: 'sender_weight',
          delta: senderWeight,
          detail: tr('attention.reason.sender_weight', { delta: senderWeight.toFixed(3) }),
        })
      }
      const channelWeight = normalizeWeight(this.policy.channel_weights[input.channel_key] ?? 0)
      if (channelWeight !== 0) {
        salience += channelWeight
        reasons.push({
          factor: 'channel_weight',
          delta: channelWeight,
          detail: tr('attention.reason.channel_weight', { delta: channelWeight.toFixed(3) }),
        })
      }

      let ruleRoute: AttentionRoute | null = null
      let ruleDelta = 0
      for (const rule of this.policy.rules) {
        if (!ruleMatches(rule, input)) continue
        const delta = clamp(rule.delta ?? 0, -RULE_DELTA_MAX, RULE_DELTA_MAX)
        if (delta !== 0) {
          ruleDelta += delta
          reasons.push({
            factor: `rule_${rule.kind}`,
            delta,
            detail: tr(`attention.reason.rule_${rule.kind}`, { pattern: rule.pattern }),
          })
        }
        if (rule.route && (!ruleRoute || routeRank(rule.route) > routeRank(ruleRoute))) {
          ruleRoute = rule.route
          reasons.push({
            factor: 'rule_route',
            delta: 0,
            detail: tr('attention.reason.rule_route', { route: rule.route }),
          })
        }
      }
      salience += ruleDelta

      const focusKeywords = new Set(
        [...this.policy.active_focus, ...input.owner_active_tasks]
          .map((value) => value.trim().toLowerCase())
          .filter(Boolean),
      )
      let focusHits = 0
      let taskHits = 0
      const lowered = input.content.toLowerCase()
      for (const keyword of focusKeywords) {
        if (!lowered.includes(keyword)) continue
        if (this.policy.active_focus.some((focus) => focus.trim().toLowerCase() === keyword)) {
          focusHits += 1
          reasons.push({
            factor: 'cocktail_focus',
            delta: focusHits === 1 ? 0.46 : 0.02,
            detail: tr('attention.reason.focus_match', { keyword }),
          })
        } else {
          taskHits += 1
          reasons.push({
            factor: 'active_task',
            delta: taskHits === 1 ? 0.28 : 0.02,
            detail: tr('attention.reason.task_match', { keyword }),
          })
        }
        if (focusHits >= 4 && taskHits >= 4) break
      }
      if (focusHits > 0) salience += 0.46 + Math.min(0.04, (focusHits - 1) * 0.02)
      if (taskHits > 0) salience += 0.28 + Math.min(0.04, (taskHits - 1) * 0.02)

      if (input.recent_burst_count >= 4) {
        const burstPenalty = input.recent_burst_count >= 8 ? -0.18 : -0.12
        salience += burstPenalty
        reasons.push({
          factor: 'burst_debounce',
          delta: burstPenalty,
          detail: tr('attention.reason.burst'),
        })
      }

      const age = Math.max(0, finiteNumber(input.oldest_unread_age_seconds))
      const ageBonus =
        age >= 7200 ? 0.12 : age >= 1800 ? 0.09 : age >= 300 ? 0.06 : age >= 60 ? 0.03 : 0
      if (ageBonus > 0) {
        salience += ageBonus
        reasons.push({
          factor: 'unread_warming',
          delta: ageBonus,
          detail: tr('attention.reason.unread_age', { seconds: Math.trunc(age) }),
        })
      }
      if (input.unread_count >= 10) {
        salience += 0.08
        reasons.push({
          factor: 'unread_count',
          delta: 0.08,
          detail: tr('attention.reason.unread_count', { count: input.unread_count }),
        })
      } else if (input.unread_count >= 3) {
        salience += 0.04
        reasons.push({
          factor: 'unread_count',
          delta: 0.04,
          detail: tr('attention.reason.unread_count', { count: input.unread_count }),
        })
      }

      salience = clamp(salience, 0, 1)
      route = ruleRoute ?? routeFromSalience(salience)
      if (
        route === 'immediate' &&
        input.recent_burst_count >= 4 &&
        !ruleRoute &&
        !input.is_mention &&
        !input.is_system_alert
      ) {
        route = 'digest'
        reasons.push({
          factor: 'burst_route',
          delta: 0,
          detail: tr('attention.reason.burst_route'),
        })
      } else if (
        route === 'badge' &&
        baseMode === 'digest' &&
        input.recent_burst_count >= 4 &&
        !ruleRoute
      ) {
        // A digest channel stays a digest under chatter; burst damping must
        // never silently turn batching into a badge-only channel.
        route = 'digest'
      }
    }

    salience = clamp(salience, 0, 1)
    const decision: AttentionDecision = {
      event_id: input.event_id,
      salience,
      route,
      reasons,
      locked_by_l0: lockedByL0,
    }
    this.recentDecisions.push({
      decision,
      input: { ...input, owner_active_tasks: [...input.owner_active_tasks] },
      at: nowIso(this.now),
    })
    this.recentDecisions = this.recentDecisions.slice(-RECENT_DECISION_LIMIT)
    return decision
  }

  learn(eventId: string, rawFeedback: AttentionFeedbackVerdict | AttentionFeedback): void {
    const feedback: AttentionFeedback =
      typeof rawFeedback === 'string'
        ? { verdict: rawFeedback }
        : { verdict: rawFeedback.verdict, ...(rawFeedback.note ? { note: rawFeedback.note } : {}) }
    if (!isAttentionFeedbackVerdict(feedback.verdict)) {
      throw new Error(`invalid attention feedback verdict: ${String(feedback.verdict)}`)
    }
    const at = nowIso(this.now)
    const stats = this.policy.feedback_stats
    stats[feedback.verdict] += 1
    const decisionRecord = [...this.recentDecisions]
      .reverse()
      .find((record) => record.decision.event_id === eventId)
    if (decisionRecord) {
      decisionRecord.feedback = {
        verdict: feedback.verdict,
        note: feedback.note ?? '',
        at,
      }
    }
    const sample: AttentionFeedbackSample = {
      event_id: eventId,
      verdict: feedback.verdict,
      note: feedback.note ?? '',
      at,
      channel_key: decisionRecord?.input.channel_key ?? '',
      sender_id: decisionRecord?.input.speaker_id ?? '',
    }
    stats.recent_samples.push(sample)
    stats.recent_samples = stats.recent_samples.slice(-FEEDBACK_SAMPLE_LIMIT)

    if (decisionRecord) {
      const senderStep =
        feedback.verdict === 'missed_urgent'
          ? 0.08
          : feedback.verdict === 'false_positive'
            ? -0.035
            : feedback.verdict === 'helpful'
              ? 0.02
              : -0.01
      const channelStep =
        feedback.verdict === 'missed_urgent'
          ? 0.06
          : feedback.verdict === 'false_positive'
            ? -0.025
            : feedback.verdict === 'helpful'
              ? 0.01
              : -0.005
      const senderId = decisionRecord.input.speaker_id
      const channelKey = decisionRecord.input.channel_key
      if (senderId) {
        this.policy.sender_weights[senderId] = normalizeWeight(
          (this.policy.sender_weights[senderId] ?? 0) + senderStep,
        )
      }
      if (channelKey) {
        this.policy.channel_weights[channelKey] = normalizeWeight(
          (this.policy.channel_weights[channelKey] ?? 0) + channelStep,
        )
      }
    }
    this.commit()
  }

  inspect(): AttentionInspection {
    return {
      owner_id: this.ownerId,
      version: this.policy.version,
      updated_at: this.policy.updated_at,
      l0_locks: Object.fromEntries(
        Object.entries(this.policy.l0_locks).map(([channel, lock]) => [channel, { ...lock }]),
      ),
      channel_defaults: { ...this.policy.channel_defaults },
      sender_weights: { ...this.policy.sender_weights },
      channel_weights: { ...this.policy.channel_weights },
      active_focus: [...this.policy.active_focus],
      rules: this.policy.rules.map((rule) => ({ ...rule })),
      history_versions: this.history.map((snapshot) => snapshot.version),
      feedback_stats: {
        ...this.policy.feedback_stats,
        recent_samples: this.policy.feedback_stats.recent_samples.map((sample) => ({ ...sample })),
      },
      recent_decisions: this.recentDecisions.map((record) => ({
        decision: { ...record.decision, reasons: record.decision.reasons.map((r) => ({ ...r })) },
        input: { ...record.input, owner_active_tasks: [...record.input.owner_active_tasks] },
        at: record.at,
        ...(record.feedback ? { feedback: { ...record.feedback } } : {}),
      })),
    }
  }

  setL0Lock(channelKey: string, mode: AttentionMode, reason?: string): AttentionInspection {
    const channel = channelKey.trim()
    if (!channel) throw new Error('channel_key is required')
    if (!isAttentionMode(mode)) throw new Error(`invalid attention mode: ${String(mode)}`)
    const trimmedReason = reason?.trim()
    this.policy.l0_locks[channel] = {
      mode,
      ...(trimmedReason ? { reason: trimmedReason } : {}),
    }
    return this.commit()
  }

  clearL0Lock(channelKey: string): AttentionInspection {
    const channel = channelKey.trim()
    if (!channel) throw new Error('channel_key is required')
    delete this.policy.l0_locks[channel]
    return this.commit()
  }

  setChannelDefault(channelKey: string, mode: AttentionMode): AttentionInspection {
    const channel = channelKey.trim()
    if (!channel) throw new Error('channel_key is required')
    if (!isAttentionMode(mode)) throw new Error(`invalid attention mode: ${String(mode)}`)
    this.policy.channel_defaults[channel] = mode
    return this.commit()
  }

  setActiveFocus(focus: readonly string[]): AttentionInspection {
    this.policy.active_focus = stringList(focus)
    return this.commit()
  }

  upsertRule(input: AttentionRuleInput): AttentionInspection {
    const normalized = normalizeRule(input)
    if (!normalized) throw new Error('invalid attention rule')
    const index = this.policy.rules.findIndex((rule) => rule.id === normalized.id)
    if (index >= 0) this.policy.rules[index] = normalized
    else this.policy.rules.push(normalized)
    return this.commit()
  }

  removeRule(ruleId: string): boolean {
    const id = ruleId.trim()
    if (!id) return false
    const before = this.policy.rules.length
    this.policy.rules = this.policy.rules.filter((rule) => rule.id !== id)
    if (this.policy.rules.length === before) return false
    this.commit()
    return true
  }

  rollback(version: number): void {
    const targetVersion = Math.trunc(finiteNumber(version, -1))
    const target = this.history.find((snapshot) => snapshot.version === targetVersion)
    if (!target) {
      throw new Error(tr('attention.policy.rollback_unknown', { version: targetVersion }))
    }
    // A rollback changes policy values, never a human's current L0 boundary.
    const currentLocks = { ...this.policy.l0_locks }
    this.policy.channel_defaults = { ...target.channel_defaults }
    this.policy.sender_weights = { ...target.sender_weights }
    this.policy.channel_weights = { ...target.channel_weights }
    this.policy.active_focus = [...target.active_focus]
    this.policy.rules = target.rules.map((rule) => ({ ...rule }))
    this.policy.l0_locks = currentLocks
    this.commit()
  }
}
