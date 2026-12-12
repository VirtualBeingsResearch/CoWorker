/**
 * Proposals: a change asked for, and the one decision that carries it out.
 *
 * A proposal is what an account asks for when the change is not theirs to
 * make alone: closing a work item, and with it taking a revision into a
 * document. Its actions are carried out by the modules that own them
 * (`work.transition` by `work`, `doc.accept_suggestion` by `doc`), and only
 * together, or not at all.
 *
 * Approving is in two parts, and the order of them is the whole point
 * (Persist-Before-Broadcast):
 *
 *  1. one transaction decides the proposal, carries out every action, writes
 *     the audit entries and leaves the notices. If any of it fails, all of it
 *     is rolled back and nothing has happened;
 *  2. only once that has committed does anything that cannot be taken back
 *     run: a CRDT update is put on the live document and told to the
 *     connections, and the events go out.
 *
 * A connection that were told of an update before it was kept could hold text
 * the database has no record of. A process that stops between the two parts
 * has left a kept change, which is told of when the next connection loads the
 * document from the database.
 */
import { actorOf, type ActorContext } from '../account.js'
import { PLATFORM_EVENT } from '../events.js'
import { PlatformError } from '../errors.js'
import { newProposalId } from '../ids.js'
import type { Proposal, ProposalAction, ProposalFilter, ProposalStatus } from '../storage/kernel.js'
import type { PlatformRepositories } from '../storage/store.js'
import type { SqlDatabase } from '../storage/sql.js'
import { formatCanonicalUri, parseCanonicalUri, proposalUri } from '../uri.js'
import type { AfterCommit } from './afterCommit.js'
import type { AuditRecorder } from './audit.js'
import type { DomainEventBus } from './events.js'
import type { Delivered, InboxService } from './inbox.js'
import type { ObjectAccess } from './modules.js'

const TITLE_MAX = 200
const SUMMARY_MAX = 2000
const DECISION_NOTE_MAX = 2000

export type ProposalDecision = Exclude<ProposalStatus, 'pending'>

/** What the module carrying an action out is given. */
export interface ActionContext {
  actor: ActorContext
  space_id: string
  proposal: Proposal
}

/** What carrying an action out amounted to. */
export interface ActionOutcome {
  /** The objects the action changed, for the audit entry. */
  affected_uris: readonly string[]
  /** What changed, in the module's own short data. */
  summary: string
  /** The event of the action, told of once the decision has committed. */
  event?: { event_type: string; object_uri: string; payload?: Record<string, unknown> }
  /**
   * What cannot be taken back, such as putting an update on a live document.
   * It runs once the decision has committed, and never before.
   */
  afterCommit?: () => void | Promise<void>
}

/**
 * Carries out one kind of action, inside the proposal's transaction. An
 * action is data a client sent: its fields are read one by one, and checked.
 */
export interface ActionExecutor {
  /** The `type` of the actions carried out, such as `work.transition`. */
  readonly type: string
  /** Says the action cannot be carried out as written, before anything is written. */
  validate?(
    action: ProposalAction,
    context: { actor: ActorContext; space_id: string },
  ): Promise<void>
  /**
   * What must not interleave with the action, by name. The locks of a
   * decision are held in the order of these names, so that two decisions
   * cannot each wait for what the other holds.
   */
  lockKey?(action: ProposalAction): string | null
  /**
   * Holds that for `work`, from before the transaction opens until what
   * follows the commit has run. A lock taken inside the transaction would let
   * a transaction wait for something that needs the database to let go first.
   */
  serialise?<T>(action: ProposalAction, context: ActionContext, work: () => Promise<T>): Promise<T>
  run(action: ProposalAction, context: ActionContext): Promise<ActionOutcome>
}

export class ActionRegistry {
  private readonly executors = new Map<string, ActionExecutor>()

  /** Makes a kind of action carryable out. Registering a kind twice is the host's mistake. */
  register(executor: ActionExecutor): this {
    if (this.executors.has(executor.type))
      throw new TypeError(`The action ${executor.type} is carried out by two executors`)
    this.executors.set(executor.type, executor)
    return this
  }

  get(type: string): ActionExecutor | undefined {
    return this.executors.get(type)
  }
}

export interface CreateProposalInput {
  space_id: string
  title: string
  summary?: string
  /** The object the proposal is about. */
  primary_uri: string
  actions: ProposalAction[]
  /** The accounts asked to decide it. */
  reviewer_ids: readonly string[]
}

export interface ProposalServiceDependencies {
  db: SqlDatabase
  repos: Pick<PlatformRepositories, 'proposals' | 'accounts'>
  actions: ActionRegistry
  access: ObjectAccess
  inbox: InboxService
  audit: AuditRecorder
  after: AfterCommit
  events: DomainEventBus
  now?: () => Date
  /** Told when what was to follow a committed approval failed. The approval stands. */
  onAfterCommitError?: (error: unknown, proposal: Proposal) => void
}

export class ProposalService {
  private readonly now: () => Date

  constructor(private readonly deps: ProposalServiceDependencies) {
    this.now = deps.now ?? (() => new Date())
  }

  /**
   * Asks for a change. The account has to be able to suggest the change on
   * the object, and every action has to be one a module can carry out.
   */
  async create(actor: ActorContext, input: CreateProposalInput): Promise<Proposal> {
    const primary = this.primaryOf(input.space_id, input.primary_uri)
    const title = checked(input.title, 'title', TITLE_MAX)
    const summary =
      input.summary === undefined ? '' : checked(input.summary, 'summary', SUMMARY_MAX, true)
    if (!(await this.deps.access.can(actor, primary, 'suggest')))
      throw PlatformError.denied('suggest')
    if (!Array.isArray(input.actions) || !input.actions.length)
      throw PlatformError.invalid('actions', 'no_action')
    for (const action of input.actions) {
      const executor = this.executorOf(action)
      await executor.validate?.(action, { actor, space_id: input.space_id })
    }
    const reviewers = await this.reviewersOf(input.reviewer_ids, primary)
    return this.deps.after.run(async (schedule) => {
      const at = this.now().toISOString()
      const proposal: Proposal = {
        proposal_id: newProposalId(),
        space_id: input.space_id,
        title,
        summary,
        proposer_id: actor.account_id,
        primary_uri: primary,
        actions: input.actions.map((action) => ({ ...action })),
        reviewer_ids: reviewers,
        status: 'pending',
        decided_by: null,
        decision_note: null,
        decided_at: null,
        created_at: at,
        updated_at: at,
      }
      await this.deps.repos.proposals.put(proposal)
      await this.deps.audit.record({
        actor,
        space_id: proposal.space_id,
        action: 'proposal.create',
        target_uri: primary,
        after: JSON.stringify({
          proposal_id: proposal.proposal_id,
          actions: proposal.actions.map(({ type }) => type),
        }),
      })
      // Those asked to decide are told in the same transaction as the asking.
      await this.deps.inbox.deliver({
        recipient_ids: reviewers,
        event_type: PLATFORM_EVENT.PROPOSAL_REQUESTED,
        space_id: proposal.space_id,
        source_domain: 'proposal',
        object_uri: primary,
        dedup_key: `${PLATFORM_EVENT.PROPOSAL_REQUESTED}:${proposal.proposal_id}`,
        title,
        summary,
        actor_id: actor.account_id,
        payload: { proposal_uri: proposalUri(proposal.space_id, proposal.proposal_id) },
      })
      schedule(() => this.tell(actor, proposal, PLATFORM_EVENT.PROPOSAL_REQUESTED, {}))
      return proposal
    })
  }

  /**
   * The proposal, for whoever wrote it, was asked to decide it, or may see
   * what it is about. Another account is told that it is not there.
   */
  async get(actor: ActorContext, proposalId: string): Promise<Proposal> {
    const proposal = await this.proposal(proposalId)
    await this.visible(actor, proposal)
    return proposal
  }

  /** The proposals of a Space this account may read, oldest first. */
  async list(
    actor: ActorContext,
    spaceId: string,
    filter: ProposalFilter = {},
  ): Promise<Proposal[]> {
    const proposals = await this.deps.repos.proposals.list(spaceId, filter)
    const readable = await Promise.all(
      proposals.map((proposal) =>
        this.deps.access.can(actor, proposal.primary_uri, 'view').catch(() => false),
      ),
    )
    return proposals.filter((_, at) => readable[at])
  }

  /** Takes the proposal back. Only whoever wrote it may. */
  async withdraw(actor: ActorContext, proposalId: string): Promise<Proposal> {
    const proposal = await this.pending(proposalId)
    await this.visible(actor, proposal)
    if (proposal.proposer_id !== actor.account_id) throw PlatformError.denied('withdraw')
    return this.deps.after.run(async (schedule) => {
      const withdrawn = await this.decided(proposal, 'withdrawn', actor, null)
      await this.deps.audit.record({
        actor,
        space_id: proposal.space_id,
        action: 'proposal.withdraw',
        target_uri: proposal.primary_uri,
        before: JSON.stringify({ status: 'pending' }),
        after: JSON.stringify({ status: 'withdrawn' }),
        proposal_id: proposal.proposal_id,
      })
      schedule(() =>
        this.tell(actor, withdrawn, PLATFORM_EVENT.PROPOSAL_DECIDED, { decision: 'withdrawn' }),
      )
      return withdrawn
    })
  }

  /**
   * Decides a proposal that is still waiting, and — on approval — carries out
   * its actions. Deciding takes the `approve` capability on the object, and
   * whoever wrote the proposal does not have a say on it.
   */
  async decide(
    actor: ActorContext,
    proposalId: string,
    decision: ProposalDecision,
    note: string | null = null,
  ): Promise<Proposal> {
    if (decision === 'withdrawn')
      throw PlatformError.invalid('decision', 'a_proposal_is_withdrawn_by_its_writer')
    // A decision is one of three things, and never whatever was sent.
    if (decision !== 'approved' && decision !== 'rejected' && decision !== 'changes_requested')
      throw PlatformError.invalid('decision', 'not_a_decision')
    const proposal = await this.pending(proposalId)
    await this.visible(actor, proposal)
    if (proposal.proposer_id === actor.account_id) throw PlatformError.denied(decision)
    await this.require(actor, proposal, 'approve')
    const words = note === null ? null : checked(note, 'note', DECISION_NOTE_MAX, true)
    return decision === 'approved'
      ? this.approve(actor, proposal, words)
      : this.close(actor, proposal, decision, words)
  }

  private async approve(
    actor: ActorContext,
    proposal: Proposal,
    note: string | null,
  ): Promise<Proposal> {
    const context: ActionContext = { actor, space_id: proposal.space_id, proposal }
    const carrying = proposal.actions.map((action, order) => ({
      action,
      order,
      executor: this.executorOf(action),
    }))
    // What each action locks is held around the whole decision, least name first.
    // A resource locked by more than one action in the same proposal is held once
    // so non-reentrant locks never wait on themselves.
    const seen = new Set<string>()
    const held = carrying
      .flatMap((entry) => {
        const key = entry.executor.serialise
          ? (entry.executor.lockKey?.(entry.action) ?? null)
          : null
        return key === null ? [] : [{ ...entry, key }]
      })
      .sort((left, right) =>
        left.key < right.key ? -1 : left.key > right.key ? 1 : left.order - right.order,
      )
      .filter(({ key }) => {
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })

    const around = <T>(at: number, work: () => Promise<T>): Promise<T> => {
      const entry = held[at]
      return entry
        ? entry.executor.serialise!(entry.action, context, () => around(at + 1, work))
        : work()
    }
    return around(0, () => this.carryOut(actor, proposal, context, carrying, note))
  }

  /** Part one: everything that is kept, in one transaction. Part two is only scheduled here. */
  private async carryOut(
    actor: ActorContext,
    proposal: Proposal,
    context: ActionContext,
    carrying: ReadonlyArray<{ action: ProposalAction; order: number; executor: ActionExecutor }>,
    note: string | null,
  ): Promise<Proposal> {
    return this.deps.after.run(async (schedule) => {
      const approved = await this.decided(proposal, 'approved', actor, note)
      const outcomes: ActionOutcome[] = []
      // In the order they were asked for, for the proposal as it now is, and each
      // one inside this transaction: one that fails rolls the decision back with it.
      for (const { action, executor } of carrying)
        outcomes.push(await executor.run(action, { ...context, proposal: approved }))
      for (const [index, outcome] of outcomes.entries()) {
        const touched = outcome.affected_uris.length
          ? outcome.affected_uris
          : [proposal.primary_uri]
        for (const uri of touched)
          await this.deps.audit.record({
            actor,
            space_id: proposal.space_id,
            action: carrying[index]!.action.type,
            target_uri: uri,
            after: outcome.summary,
            proposal_id: proposal.proposal_id,
          })
      }
      await this.deps.audit.record({
        actor,
        space_id: proposal.space_id,
        action: 'proposal.approve',
        target_uri: proposal.primary_uri,
        before: JSON.stringify({ status: 'pending' }),
        after: JSON.stringify({ status: 'approved' }),
        proposal_id: proposal.proposal_id,
      })
      await this.tellWriter(actor, approved, 'approved', note)

      // Part two. Nothing of it runs unless everything above has committed.
      schedule(async () => {
        for (const outcome of outcomes) {
          try {
            await outcome.afterCommit?.()
          } catch (error) {
            this.deps.onAfterCommitError?.(error, approved)
          }
        }
        for (const outcome of outcomes) {
          const event = outcome.event
          if (!event) continue
          await this.deps.events.emit({
            event_type: event.event_type,
            actor,
            space_id: proposal.space_id,
            object_uri: event.object_uri,
            payload: event.payload,
          })
        }
        await this.tell(actor, approved, PLATFORM_EVENT.PROPOSAL_DECIDED, {
          decision: 'approved',
          affected_uris: outcomes.flatMap(({ affected_uris }) => affected_uris),
        })
      })
      return approved
    })
  }

  private async close(
    actor: ActorContext,
    proposal: Proposal,
    decision: 'rejected' | 'changes_requested',
    note: string | null,
  ): Promise<Proposal> {
    return this.deps.after.run(async (schedule) => {
      const closed = await this.decided(proposal, decision, actor, note)
      await this.deps.audit.record({
        actor,
        space_id: proposal.space_id,
        action: `proposal.${decision}`,
        target_uri: proposal.primary_uri,
        before: JSON.stringify({ status: 'pending' }),
        after: JSON.stringify({ status: decision }),
        proposal_id: proposal.proposal_id,
      })
      await this.tellWriter(actor, closed, decision, note)
      schedule(() => this.tell(actor, closed, PLATFORM_EVENT.PROPOSAL_DECIDED, { decision }))
      return closed
    })
  }

  /** The one write that makes a decision, and only from `pending`: a proposal is decided once. */
  private async decided(
    proposal: Proposal,
    decision: ProposalDecision,
    actor: ActorContext,
    note: string | null,
  ): Promise<Proposal> {
    const at = this.now().toISOString()
    const wrote = await this.deps.repos.proposals.decide(
      proposal.proposal_id,
      decision,
      actor.account_id,
      note,
      at,
    )
    if (!wrote) throw new PlatformError('block_or_version_conflict')
    return {
      ...proposal,
      status: decision,
      decided_by: actor.account_id,
      decision_note: note,
      decided_at: at,
      updated_at: at,
    }
  }

  /** Leaves the decision in the inbox of whoever wrote the proposal. */
  private tellWriter(
    actor: ActorContext,
    proposal: Proposal,
    decision: ProposalDecision,
    note: string | null,
  ): Promise<Delivered> {
    return this.deps.inbox.deliver({
      recipient_ids: [proposal.proposer_id],
      event_type: PLATFORM_EVENT.PROPOSAL_DECIDED,
      space_id: proposal.space_id,
      source_domain: 'proposal',
      object_uri: proposal.primary_uri,
      dedup_key: `${PLATFORM_EVENT.PROPOSAL_DECIDED}:${proposal.proposal_id}`,
      title: proposal.title,
      summary: note ?? '',
      actor_id: actor.account_id,
      payload: {
        proposal_uri: proposalUri(proposal.space_id, proposal.proposal_id),
        decision,
        note,
      },
    })
  }

  private async tell(
    actor: ActorContext,
    proposal: Proposal,
    eventType: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.deps.events.emit({
      event_type: eventType,
      actor,
      space_id: proposal.space_id,
      object_uri: proposal.primary_uri,
      payload: {
        proposal_id: proposal.proposal_id,
        proposal_uri: proposalUri(proposal.space_id, proposal.proposal_id),
        ...payload,
      },
    })
  }

  private async proposal(proposalId: string): Promise<Proposal> {
    const proposal = await this.deps.repos.proposals.get(proposalId)
    if (!proposal) throw new PlatformError('not_found')
    return proposal
  }

  private async pending(proposalId: string): Promise<Proposal> {
    const proposal = await this.proposal(proposalId)
    // A proposal that is decided is not decided again, and the client's idea of it is out of date.
    if (proposal.status !== 'pending') throw new PlatformError('block_or_version_conflict')
    return proposal
  }

  private require(
    actor: ActorContext,
    proposal: Proposal,
    level: 'view' | 'approve',
  ): Promise<void> {
    return this.deps.access.can(actor, proposal.primary_uri, level).then((may) => {
      if (!may) throw PlatformError.denied(level)
    })
  }

  /** Whether the account may read the proposal. One that may not is told that it is not there. */
  private async visible(actor: ActorContext, proposal: Proposal): Promise<void> {
    if (!(await this.deps.access.can(actor, proposal.primary_uri, 'view').catch(() => false)))
      throw new PlatformError('not_found')
  }

  /** The object a proposal is about: canonical, and of the Space the proposal is in. */
  private primaryOf(spaceId: string, uri: string): string {
    const parsed = parseCanonicalUri(uri)
    if (!parsed || parsed.kind !== 'object')
      throw PlatformError.invalid('primary_uri', 'not_an_object_uri')
    if (parsed.space_id !== spaceId) throw PlatformError.invalid('primary_uri', 'not_in_this_space')
    return formatCanonicalUri(parsed)
  }

  private executorOf(action: ProposalAction): ActionExecutor {
    // A proposal is only asked for with actions a module can carry out.
    if (!action || typeof action !== 'object' || typeof action.type !== 'string')
      throw PlatformError.invalid('actions', 'an_action_has_no_type')
    const executor = this.deps.actions.get(action.type)
    if (!executor) throw PlatformError.invalid('actions', 'no_module_carries_this_out')
    return executor
  }

  /** The accounts asked to decide, each once, active, and able to see the object. */
  private async reviewersOf(ids: readonly string[], primaryUri: string): Promise<string[]> {
    const unique = [...new Set(ids)]
    if (!unique.length) throw PlatformError.invalid('reviewer_ids', 'nobody_is_asked')
    for (const id of unique) {
      const account = await this.deps.repos.accounts.getAccount(id)
      if (
        !account ||
        account.status !== 'active' ||
        !(await this.deps.access.can(actorOf(account), primaryUri, 'view').catch(() => false))
      )
        throw PlatformError.invalid('reviewer_ids', 'not_an_account')
    }
    return unique
  }
}

const checked = (text: string, parameter: string, max: number, emptyAllowed = false): string => {
  if (typeof text !== 'string') throw PlatformError.invalid(parameter, 'not_text')
  const flat = text.trim()
  if (!flat.length && !emptyAllowed) throw PlatformError.invalid(parameter, 'empty')
  if (flat.length > max) throw PlatformError.invalid(parameter, 'too_long')
  return flat
}
