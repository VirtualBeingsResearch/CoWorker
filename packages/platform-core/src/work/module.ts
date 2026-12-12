/**
 * The `work` module: projects, the work items in them, and what hangs on them.
 *
 * The module answers for its objects the questions everyone asks of a module
 * — what an account may do with one, what to call one, and how it reads — and
 * it carries out the move of a work item that a proposal's approval makes, in
 * the same transaction as everything else the proposal does.
 *
 * An item's body is a document. It is the `doc` module that keeps it, and
 * this module that says where it hangs; so the two are built together.
 */
import type { ActorContext } from '../account.js'
import type { DocService } from '../collab/service.js'
import { PLATFORM_EVENT } from '../events.js'
import { PlatformError } from '../errors.js'
import type { DomainEventEnvelope } from '../kernel/events.js'
import type {
  CanonicalProjection,
  ObjectCardSummary,
  PlatformModuleContext,
  ProjectionOptions,
  SpaceModule,
} from '../kernel/modules.js'
import type { ActionContext, ActionExecutor, ActionOutcome } from '../kernel/proposals.js'
import type { PermissionLevel } from '../permission/model.js'
import type { ProposalAction } from '../storage/kernel.js'
import { objectUri, parseCanonicalUri, withoutRoutingHint } from '../uri.js'
import { WorkItems } from './items.js'
import { WorkProjects } from './projects.js'

/** The `type` of the proposal action that moves a work item to another state. */
export const TRANSITION = 'work.transition'

export interface WorkModuleOptions {
  now?: () => Date
}

export class WorkModule implements SpaceModule {
  readonly id = 'work' as const
  readonly projects: WorkProjects
  readonly items: WorkItems
  /** Carries out the move of a work item that a proposal's approval makes. */
  readonly transition: ActionExecutor
  private readonly stop: () => void

  constructor(ctx: PlatformModuleContext, docs: DocService, options: WorkModuleOptions = {}) {
    this.projects = new WorkProjects(ctx, options.now)
    this.items = new WorkItems(ctx, docs, options.now)
    this.items.mount()
    // What the body of an item says is what the item is found by, as soon as it is kept.
    this.stop = ctx.events.on(
      {
        name: 'work.reindex',
        listener: (event) => this.reindex(event),
      },
      PLATFORM_EVENT.DOC_UPDATED,
    )
    this.transition = new TransitionExecutor(this.items)
  }

  /** Stops listening for what the bodies of items say. The items themselves stay as they are. */
  close(): void {
    this.stop()
  }

  private async reindex(event: DomainEventEnvelope): Promise<void> {
    const docId = event.payload['doc_id']
    // Only a document that is the body of an item is reindexed; the others are nobody's here.
    if (typeof docId === 'string') await this.items.reindex(docId)
  }

  async projectObject(
    actor: ActorContext,
    uri: string,
    options: ProjectionOptions,
  ): Promise<CanonicalProjection> {
    return this.items.project(actor, uri, options)
  }

  async resolveCardSummary(uri: string, actor: ActorContext): Promise<ObjectCardSummary> {
    return this.items.card(actor, uri)
  }

  async checkAccess(actor: ActorContext, uri: string, action: PermissionLevel): Promise<boolean> {
    const canonical = parseCanonicalUri(withoutRoutingHint(uri))
    if (canonical?.kind === 'project') {
      const project = await this.items.access
        .project(canonical.space_id, canonical.project_id)
        .catch(() => undefined)
      return project ? this.items.access.may(actor, project, action) : false
    }
    return this.items.mayWithUri(actor, uri, action)
  }

  async objectTitle(uri: string): Promise<string | null> {
    const object = parseCanonicalUri(withoutRoutingHint(uri))
    if (object?.kind !== 'object' || object.module !== 'work') return null
    const item = await this.items.item(object.object_id).catch(() => undefined)
    return item && item.space_id === object.space_id ? item.title : null
  }
}

/**
 * Moves a work item to another state, as one action of a proposal.
 *
 * The item and the state are found and said to be the project's before the
 * proposal is made, so that what must not interleave with the decision is
 * known before any lock is taken. An approved proposal moves the item where
 * it says even where the workflow does not lead: the approval is the decision
 * that it is right.
 */
export class TransitionExecutor implements ActionExecutor {
  readonly type = TRANSITION

  constructor(private readonly items: WorkItems) {}

  async validate(
    action: ProposalAction,
    context: { actor: ActorContext; space_id: string },
  ): Promise<void> {
    const address = parseCanonicalUri(
      typeof action['item_uri'] === 'string' ? action['item_uri'] : '',
    )
    if (address?.kind !== 'object' || address.module !== 'work')
      throw PlatformError.invalid('item_uri', 'not_an_item')
    if (address.space_id !== context.space_id)
      throw PlatformError.invalid('item_uri', 'not_in_this_space')
    let item
    try {
      item = await this.items.item(address.object_id)
    } catch {
      throw PlatformError.invalid('item_uri', 'unknown')
    }
    if (
      item.space_id !== context.space_id ||
      !(await this.items.access.mayWith(context.actor, item, 'view'))
    )
      throw PlatformError.invalid('item_uri', 'unknown')
    if (!(await this.items.access.mayWith(context.actor, item, 'suggest')))
      throw PlatformError.denied('suggest')
    const project = await this.items.access.projectOfItem(item)
    const status = action['status']
    if (typeof status !== 'string' || !project.workflow.states.some(({ id }) => id === status))
      throw PlatformError.invalid('status', 'unknown_value')
    const expected = action['expected_version']
    if (expected !== undefined && (!Number.isSafeInteger(expected) || Number(expected) < 1))
      throw PlatformError.invalid('expected_version', 'not_a_version')
    action['item_id'] = item.item_id
  }

  lockKey(action: ProposalAction): string | null {
    return `work:${String(action['item_id'])}`
  }

  /** The item's turn is taken before the transaction opens and given up after what follows the commit has run. */
  serialise<T>(
    action: ProposalAction,
    _context: ActionContext,
    work: () => Promise<T>,
  ): Promise<T> {
    return this.items.oneAtATime(String(action['item_id']), work)
  }

  async run(action: ProposalAction, context: ActionContext): Promise<ActionOutcome> {
    const expected = action['expected_version']
    const result = await this.items.transition(
      context.actor,
      String(action['item_id']),
      action['status'],
      {
        expected_version: expected,
        proposal: context.proposal,
      },
    )
    return {
      affected_uris: [objectUri('work', context.space_id, result.item.item_id)],
      summary: JSON.stringify({
        item_id: result.item.item_id,
        item_key: result.item.item_key,
        status: result.item.status,
        version: result.item.version,
        blocked_by_open: result.blocked_by_open,
      }),
    }
  }
}
