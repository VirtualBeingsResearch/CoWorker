/**
 * The domain event bus, and the loop breaker that stands in front of it.
 *
 * Every write a service makes ends in one event here. What is told of it (the
 * push channel, a module that acts on what another one did) runs only once
 * the write is committed, and never inside the writer's transaction.
 *
 * Two collaborators can go on answering each other's writes without end, so
 * each event says how deep in such a chain it is (`agent_hop_depth`). A
 * person's write is depth 0, and every chain starts over whenever a person
 * takes part. A write made while an event is being handled, or by an agent on
 * an object that another collaborator has just written to, is one link deeper.
 * An event that would reach the Space's `max_agent_hop_depth`, or that an
 * agent makes too often on one object, is not told of at all: the chain is cut
 * there, and the host is told so that a person can be asked to look.
 *
 * `ActorContext.kind` is read here and nowhere else in the kernel. It is what
 * tells a person's write from an automated one, and it grants nothing.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { ActorContext } from '../account.js'
import type { PlatformRepositories } from '../storage/store.js'

export interface DomainEventEnvelope {
  event_id: string
  event_type: string
  space_id: string
  object_uri: string
  actor_id: string
  actor_kind: ActorContext['kind']
  payload: Readonly<Record<string, unknown>>
  occurred_at: string
  /** One id for everything that happened in the chain this event is in. */
  correlation_id: string
  /** The event this one answers, when it answers one. */
  causation_id: string | null
  /** 0 for a person's write and for a write that starts a chain; one more for each link after it. */
  agent_hop_depth: number
}

export interface EventPlan {
  event_type: string
  actor: ActorContext
  space_id: string
  object_uri: string
  payload?: Record<string, unknown>
  /**
   * The event this write answers. It is the event whose handling is running,
   * when a listener writes; `null` says the write stands on its own.
   */
  in_reply_to?: DomainEventEnvelope | null
  correlation_id?: string
}

export type LoopTripReason = 'hop_depth' | 'rate_window'

/** Why the loop breaker did not tell anyone of an event. */
export interface LoopTrip {
  reason: LoopTripReason
  plan: EventPlan
  /** The depth the event would have had, or how many writes came before it in the window. */
  reached: number
  limit: number
  cause: DomainEventEnvelope | null
  /** The chain that was cut. One notice is left for one chain. */
  correlation_id: string
  /** Whether a notice was left for this cut. One that follows another cut of the same account and object inside the window is already said. */
  notified: boolean
}

export type EmitResult =
  { tripped: false; event: DomainEventEnvelope } | { tripped: true; trip: LoopTrip }

export interface LoopBreakerLimits {
  /** How long after a write an agent's next write to the same object is read as an answer to it. */
  chainWindowMs: number
  /** How long an agent's writes to one object are counted over. */
  windowMs: number
  /** How many writes an agent may make to one object inside the window. */
  maxPerWindow: number
}

export const DEFAULT_MAX_AGENT_HOP_DEPTH = 6
export const DEFAULT_LOOP_LIMITS: LoopBreakerLimits = {
  chainWindowMs: 5 * 60_000,
  windowMs: 60_000,
  maxPerWindow: 30,
}

/** What was being told of when something the writer never sees failed. */
export interface ListenerFailure {
  error: unknown
  /** The event a listener was being told of, when it was one. */
  event: DomainEventEnvelope | null
  /** The chain the loop breaker cut, when it was that notice. */
  trip: LoopTrip | null
  /** The listener's own name, when it gave one. */
  name: string | undefined
}

export interface EventBusOptions {
  repos: Pick<PlatformRepositories, 'spaceConfigs'>
  now?: () => Date
  limits?: Partial<LoopBreakerLimits>
  /** Told when the loop breaker cut a chain. A host leaves the notice from here. */
  onTripped?: (trip: LoopTrip) => void | Promise<void>
  /** Told when a listener or that notice failed. The writer is never told. */
  onListenerError?: (failure: ListenerFailure) => void
}

export interface EventSubscription {
  listener: (event: DomainEventEnvelope) => void | Promise<void>
  name?: string
}

/** The last write to one object, and the chain it is the end of. */
interface ChainState {
  actor_id: string
  depth: number
  at: number
  correlation_id: string
}

const SWEEP_AT = 10_000
const chainKeyOf = (plan: Pick<EventPlan, 'space_id' | 'object_uri'>) =>
  `${plan.space_id}\n${plan.object_uri}`
const windowKeyOf = (plan: Pick<EventPlan, 'actor' | 'object_uri'>) =>
  `${plan.actor.account_id}\n${plan.object_uri}`

export class DomainEventBus {
  private readonly handling = new AsyncLocalStorage<DomainEventEnvelope>()
  private readonly listeners = new Set<{
    types: ReadonlySet<string> | undefined
    subscription: EventSubscription
  }>()
  private readonly chains = new Map<string, ChainState>()
  private readonly windows = new Map<string, number[]>()
  /** Until when an account's writes to one object are cut without being said again. */
  private readonly muted = new Map<string, number>()
  private readonly limits: LoopBreakerLimits
  private readonly now: () => Date

  constructor(private readonly options: EventBusOptions) {
    this.limits = { ...DEFAULT_LOOP_LIMITS, ...options.limits }
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Tells `listener` of every event, or only of the event types named.
   * Returns what stops it.
   */
  on(subscription: EventSubscription, ...types: string[]): () => void {
    const entry = { types: types.length ? new Set(types) : undefined, subscription }
    this.listeners.add(entry)
    return () => {
      this.listeners.delete(entry)
    }
  }

  /** The event whose handling is running, when this was called by a listener. */
  current(): DomainEventEnvelope | undefined {
    return this.handling.getStore()
  }

  /**
   * Makes the event of a write, has the loop breaker look at it, and tells the
   * listeners. The write is over and committed when this is called.
   */
  async emit(plan: EventPlan): Promise<EmitResult> {
    const now = this.now().getTime()
    const cause =
      plan.in_reply_to === undefined ? (this.handling.getStore() ?? null) : plan.in_reply_to
    const chainKey = chainKeyOf(plan)
    const last = this.chains.get(chainKey)

    // A person's write is where every chain starts. An agent's write is a link
    // of the chain it answers, and otherwise a link of the one on its object
    // when another collaborator has just written to it.
    let depth = 0
    let correlation = plan.correlation_id ?? `cor_${randomUUID()}`
    if (plan.actor.kind === 'agent' && cause) {
      depth = cause.agent_hop_depth + 1
      correlation = plan.correlation_id ?? cause.correlation_id
    } else if (
      plan.actor.kind === 'agent' &&
      last &&
      last.actor_id !== plan.actor.account_id &&
      now - last.at <= this.limits.chainWindowMs
    ) {
      depth = last.depth + 1
      correlation = plan.correlation_id ?? last.correlation_id
    }
    this.chains.set(chainKey, {
      actor_id: plan.actor.account_id,
      depth,
      at: now,
      correlation_id: correlation,
    })

    const config = await this.options.repos.spaceConfigs.get(plan.space_id)
    const maxDepth = config?.max_agent_hop_depth ?? DEFAULT_MAX_AGENT_HOP_DEPTH
    // A limit of 0 leaves no room for a chain at all. A first write is never a link.
    if (depth > 0 && depth >= maxDepth)
      return this.trip('hop_depth', plan, depth, maxDepth, cause, correlation, now)

    if (plan.actor.kind === 'agent') {
      const windowKey = windowKeyOf(plan)
      const recent = (this.windows.get(windowKey) ?? []).filter(
        (at) => now - at < this.limits.windowMs,
      )
      if (recent.length >= this.limits.maxPerWindow)
        return this.trip(
          'rate_window',
          plan,
          recent.length,
          this.limits.maxPerWindow,
          cause,
          correlation,
          now,
        )
      recent.push(now)
      this.windows.set(windowKey, recent)
    }
    this.sweep(now)

    const event: DomainEventEnvelope = {
      event_id: `evt_${randomUUID()}`,
      event_type: plan.event_type,
      space_id: plan.space_id,
      object_uri: plan.object_uri,
      actor_id: plan.actor.account_id,
      actor_kind: plan.actor.kind,
      payload: Object.freeze({ ...(plan.payload ?? {}) }),
      occurred_at: new Date(now).toISOString(),
      // Everything in a chain shares the id it began with.
      correlation_id: correlation,
      causation_id: cause?.event_id ?? null,
      agent_hop_depth: depth,
    }
    await this.tell(event)
    return { tripped: false, event }
  }

  /** Tells the listeners, each inside the event, so that what it writes answers it. */
  private async tell(event: DomainEventEnvelope): Promise<void> {
    const telling = [...this.listeners]
      .filter(({ types }) => !types || types.has(event.event_type))
      .map(({ subscription: { listener, name } }) =>
        // An async call turns a listener that throws at once into one that
        // fails, which is caught like any other failure.
        this.handling
          .run(event, async () => listener(event))
          .catch((error: unknown) => this.report(error, { event, name })),
      )
    await Promise.all(telling)
  }

  private async trip(
    reason: LoopTripReason,
    plan: EventPlan,
    reached: number,
    limit: number,
    cause: DomainEventEnvelope | null,
    correlation: string,
    now: number,
  ): Promise<EmitResult> {
    // The chain is cut: the next write to this object starts a chain of its own.
    this.chains.set(chainKeyOf(plan), {
      actor_id: plan.actor.account_id,
      depth: 0,
      at: now,
      correlation_id: `cor_${randomUUID()}`,
    })
    // An account that keeps writing to one object is cut each time, and is
    // said of once per window: a notice for every cut would be a flood of its own.
    const windowKey = windowKeyOf(plan)
    const alreadySaid = reason === 'rate_window' && now < (this.muted.get(windowKey) ?? 0)
    if (reason === 'rate_window' && !alreadySaid)
      this.muted.set(windowKey, now + this.limits.windowMs)
    const trip: LoopTrip = {
      reason,
      plan,
      reached,
      limit,
      cause,
      correlation_id: correlation,
      notified: !alreadySaid,
    }
    if (!alreadySaid) {
      // The notice is left on the host's own account: failing to leave it is
      // not the writer's failure.
      try {
        await this.options.onTripped?.(trip)
      } catch (error) {
        this.report(error, { trip, name: 'onTripped' })
      }
    }
    return { tripped: true, trip }
  }

  private report(
    error: unknown,
    context: { event?: DomainEventEnvelope; trip?: LoopTrip; name?: string },
  ): void {
    this.options.onListenerError?.({
      error,
      event: context.event ?? null,
      trip: context.trip ?? null,
      name: context.name,
    })
  }

  /** Forgets what is older than any window reads, once there is a lot of it. */
  private sweep(now: number): void {
    const horizon = now - Math.max(this.limits.chainWindowMs, this.limits.windowMs)
    if (this.chains.size >= SWEEP_AT)
      for (const [key, state] of this.chains) if (state.at < horizon) this.chains.delete(key)
    if (this.windows.size >= SWEEP_AT)
      for (const [key, stamps] of this.windows)
        if (!stamps.some((at) => at >= horizon)) this.windows.delete(key)
    if (this.muted.size >= SWEEP_AT)
      for (const [key, until] of this.muted) if (until < now) this.muted.delete(key)
  }
}
