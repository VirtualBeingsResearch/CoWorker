import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { TriggerRecord } from '@coworker/contracts'
import { getLogger } from '../logger.js'
import type { TriggerStore } from './store.js'
import type {
  TriggerCandidateSink,
  TriggerRecordOf,
  TriggerRuntimeConfig,
  TriggerSource,
} from './types.js'
import { loadTriggerRuntimeConfig } from './types.js'

const log = getLogger('core.triggers.webhook')

type WebhookRecord = TriggerRecordOf<'webhook'>

/** Prefix of every generated webhook token, so it is recognizable in logs. */
export const WEBHOOK_TOKEN_PREFIX = 'whk_'

/** Requests a token may burst before the bucket empties. */
export const DEFAULT_WEBHOOK_RATE_LIMIT_BURST = 10

/** Tokens added to a bucket each second. */
export const DEFAULT_WEBHOOK_RATE_LIMIT_REFILL_PER_SECOND = 1

/** Number of leading token characters kept in the persisted preview. */
const TOKEN_PREVIEW_CHARS = 12

export interface WebhookTokenMaterial {
  /** Plaintext token; returned to the caller once and never persisted. */
  token: string
  /** SHA-256 hex digest stored on the record. */
  tokenHash: string
  /** `whk_xxxxxxxx...` prefix safe to show in list views. */
  tokenPreview: string
}

/** Creates a 256-bit URL-safe token and its persisted digest/preview. */
export function generateWebhookToken(): WebhookTokenMaterial {
  const token = `${WEBHOOK_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
  return {
    token,
    tokenHash: hashWebhookToken(token),
    tokenPreview: `${token.slice(0, TOKEN_PREVIEW_CHARS)}...`,
  }
}

/** SHA-256 hex digest of a token, the only form that is persisted. */
export function hashWebhookToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

/** Relative callback URL returned with a freshly created webhook trigger. */
export function webhookTriggerUrl(token: string): string {
  return `/api/triggers/webhook/${encodeURIComponent(token)}`
}

/**
 * Compares two SHA-256 hex digests in constant time. Used after the hash index
 * lookup so a byte-for-byte mismatch cannot be distinguished by timing.
 */
export function webhookTokenDigestMatches(storedHash: string, candidateHash: string): boolean {
  const stored = Buffer.from(storedHash, 'hex')
  const candidate = Buffer.from(candidateHash, 'hex')
  if (stored.length === 0 || stored.length !== candidate.length) return false
  return timingSafeEqual(stored, candidate)
}

export interface WebhookReceiveInput {
  bodyText: string
  contentType?: string
  method?: string
  /** Caller address or proxy hint, never trusted for authorization. */
  remoteHint?: string
}

export type WebhookReceiveResult =
  | { status: 'accepted'; triggerId: string }
  | { status: 'filtered'; triggerId: string }
  | { status: 'rate_limited'; triggerId: string }
  | { status: 'not_found' }
  | { status: 'disabled' }

export interface WebhookTriggerSourceOptions {
  sink: TriggerCandidateSink
  /** Optional store used to re-check a record's live status on delivery. */
  store?: TriggerStore
  config?: Partial<TriggerRuntimeConfig>
  /** Overrides the default burst of 10 requests per token. */
  rateLimitBurst?: number
  /** Overrides the default refill of 1 token per second. */
  rateLimitRefillPerSecond?: number
  /** Clock injection for deterministic rate-limit tests. */
  now?: () => number
}

interface RateBucket {
  tokens: number
  updatedAtMs: number
}

/**
 * Receives authenticated webhook callbacks for `webhook` triggers.
 *
 * Records are indexed by the persisted `token_hash`; the plaintext token only
 * lives in the caller's request. Each token gets an independent token bucket
 * so one noisy integration cannot exhaust another's budget.
 */
export class WebhookTriggerSource implements TriggerSource<'webhook'> {
  readonly kind = 'webhook' as const

  private readonly sink: TriggerCandidateSink
  private readonly store: TriggerStore | undefined
  readonly config: TriggerRuntimeConfig
  private readonly rateLimitBurst: number
  private readonly rateLimitRefillPerSecond: number
  private readonly now: () => number
  private readonly byHash = new Map<string, WebhookRecord>()
  private readonly buckets = new Map<string, RateBucket>()
  private records: TriggerRecord[] = []
  private started = false

  constructor(options: WebhookTriggerSourceOptions) {
    this.sink = options.sink
    this.store = options.store
    this.config = { ...loadTriggerRuntimeConfig(), ...options.config }
    this.rateLimitBurst = positiveNumber(options.rateLimitBurst, DEFAULT_WEBHOOK_RATE_LIMIT_BURST)
    this.rateLimitRefillPerSecond = nonNegativeNumber(
      options.rateLimitRefillPerSecond,
      DEFAULT_WEBHOOK_RATE_LIMIT_REFILL_PER_SECOND,
    )
    this.now = options.now ?? (() => Date.now())
  }

  sync(records: readonly TriggerRecord[]): void {
    this.records = [...records]
    this.byHash.clear()
    if (!this.config.enableWebhook) return
    const liveHashes = new Set<string>()
    for (const record of this.records) {
      if (record.trigger.kind !== 'webhook' || record.state.status !== 'active') continue
      const webhook = record as WebhookRecord
      const hash = webhook.trigger.token_hash
      if (!hash) continue
      this.byHash.set(hash, webhook)
      liveHashes.add(hash)
    }
    // A deleted, paused, or rotated token must not keep a rate-limit budget.
    for (const hash of [...this.buckets.keys()]) {
      if (!liveHashes.has(hash)) this.buckets.delete(hash)
    }
  }

  start(): void {
    this.started = true
    this.sync(this.records)
  }

  stop(): void {
    this.started = false
    this.byHash.clear()
  }

  /** Whether the token belongs to an active, armed webhook record. */
  hasToken(token: string): boolean {
    return this.findRecord(token) !== null
  }

  /** Handles one callback and reports what happened to it. */
  receive(token: string, input: WebhookReceiveInput): WebhookReceiveResult {
    if (!this.config.enableWebhook) return { status: 'disabled' }
    if (!this.started) return { status: 'not_found' }
    const record = this.findRecord(token)
    if (!record) return { status: 'not_found' }

    if (!this.consumeRateLimit(record.trigger.token_hash)) {
      log.warn(`Webhook rate limit hit for trigger ${record.id}`)
      return { status: 'rate_limited', triggerId: record.id }
    }

    const pattern = record.trigger.payload_pattern?.trim().toLowerCase()
    if (pattern && !input.bodyText.toLowerCase().includes(pattern)) {
      return { status: 'filtered', triggerId: record.id }
    }

    const dedupe = this.store
      ? this.store.get(record.id)
      : this.records.find((candidate) => candidate.id === record.id)
    if (!dedupe || dedupe.state.status !== 'active') return { status: 'not_found' }

    this.sink.handleCandidate({
      recordId: record.id,
      reason: 'matched',
      matchedAt: new Date(this.now()),
      context: {
        label: record.trigger.label ?? '',
        content_type: input.contentType ?? '',
        method: input.method ?? '',
        body: input.bodyText,
        ...(input.remoteHint ? { remote: input.remoteHint } : {}),
      },
    })
    return { status: 'accepted', triggerId: record.id }
  }

  /** Returns the active record whose `token_hash` matches, in constant time. */
  private findRecord(token: string): WebhookRecord | null {
    if (!this.config.enableWebhook || !this.started || !token) return null
    const candidateHash = hashWebhookToken(token)
    const record = this.byHash.get(candidateHash)
    if (!record) return null
    return webhookTokenDigestMatches(record.trigger.token_hash, candidateHash) ? record : null
  }

  private consumeRateLimit(tokenHash: string): boolean {
    const nowMs = this.now()
    let bucket = this.buckets.get(tokenHash)
    if (!bucket) {
      bucket = { tokens: this.rateLimitBurst, updatedAtMs: nowMs }
      this.buckets.set(tokenHash, bucket)
    } else {
      const elapsedSeconds = Math.max(0, nowMs - bucket.updatedAtMs) / 1000
      bucket.tokens = Math.min(
        this.rateLimitBurst,
        bucket.tokens + elapsedSeconds * this.rateLimitRefillPerSecond,
      )
      bucket.updatedAtMs = nowMs
    }
    if (bucket.tokens < 1) return false
    bucket.tokens -= 1
    return true
  }
}

function positiveNumber(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function nonNegativeNumber(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}
