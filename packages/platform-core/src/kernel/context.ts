/**
 * The kernel, put together.
 *
 * A host opens a store, says where the `im-proto` Spaces are read from, and
 * gets everything the platform's services share: the event bus with the loop
 * breaker, the inbox, the audit trail, and the services over them. What a
 * module is given is this same kernel, and nothing of the host's own.
 *
 * Two things are wired here rather than left to the host, because forgetting
 * either would be felt only much later:
 *
 *  - every event is handed to the modules that act on events;
 *  - a chain the loop breaker cuts is left in the inbox of whoever governs the
 *    Space, as a notice.
 */
import type { SpaceReader } from '../permission/spaceSource.js'
import type { SqlDatabase } from '../storage/sql.js'
import type { PlatformRepositories } from '../storage/store.js'
import { AfterCommit } from './afterCommit.js'
import { AuditRecorder } from './audit.js'
import {
  DomainEventBus,
  type ListenerFailure,
  type LoopBreakerLimits,
  type LoopTrip,
} from './events.js'
import { ObjectGraphService, ReferenceIndexer } from './graph.js'
import { InboxService, governorAccountIds, type InboxChange } from './inbox.js'
import { ModuleRegistry, type PlatformModuleContext } from './modules.js'
import { ActionRegistry, ProposalService } from './proposals.js'
import { WorkRunService } from './runs.js'
import { SearchService } from './search.js'
import { ThreadService } from './threads.js'
import { objectUri } from '../uri.js'

export interface KernelDependencies {
  db: SqlDatabase
  repos: PlatformRepositories
  spaces: SpaceReader
  now?: () => Date
  limits?: Partial<LoopBreakerLimits>
  onListenerError?: (failure: ListenerFailure) => void
  onEffectError?: (error: unknown) => void
  onModuleError?: (error: unknown, uri: string) => void
  onInboxChange?: (change: InboxChange) => void | Promise<void>
  /** Told of a chain the loop breaker cut, once its notice is left. The notice is not told of on the bus. */
  onChainCut?: (trip: LoopTrip) => void | Promise<void>
  /** Told when what was to follow a committed approval failed. The approval stands. */
  onAfterCommitError?: (error: unknown) => void
}

/** The kernel: what a module is given, and the services it is given them through. */
export interface Kernel extends PlatformModuleContext {
  readonly after: AfterCommit
  readonly events: DomainEventBus
  readonly inbox: InboxService
  readonly audit: AuditRecorder
  readonly modules: ModuleRegistry
  readonly access: ModuleRegistry
  /** What carries the actions of proposals out. A module registers the kinds it owns. */
  readonly actions: ActionRegistry
  readonly graph: ObjectGraphService
  readonly threads: ThreadService
  readonly proposals: ProposalService
  readonly runs: WorkRunService
  readonly search: SearchService
  /**
   * Forgets a Tag of a Space everywhere the platform names it, as `im-proto`
   * reports that the Tag is gone. The Tag itself is `im-proto`'s and is
   * already gone there.
   */
  forgetTag(spaceId: string, tagId: string): Promise<TagForgotten>
}

/** How many places named the Tag, by what keeps them. */
export interface TagForgotten {
  collections: number
  projects: number
  items: number
  folders: number
}

export function createKernel(deps: KernelDependencies): Kernel {
  const now = deps.now ?? (() => new Date())
  const { db, repos, spaces } = deps

  const after = new AfterCommit(db, { onEffectError: deps.onEffectError })
  const audit = new AuditRecorder(repos, now)
  const inbox = new InboxService(repos, { now, onChange: deps.onInboxChange })
  const modules = new ModuleRegistry({ onError: deps.onModuleError })
  const graph = new ObjectGraphService(repos, now)
  const actions = new ActionRegistry()
  // What the texts of the platform name, as links. A work item's short key is
  // resolved in the Space the text is in.
  const references = new ReferenceIndexer(graph, async (spaceId, key) => {
    const item = await repos.works.byKey(spaceId, key)
    return item ? objectUri('work', spaceId, item.item_id) : null
  })

  const events = new DomainEventBus({
    repos,
    now,
    limits: deps.limits,
    onListenerError: deps.onListenerError,
    onTripped: async (trip) => {
      await cutChain(trip, spaces, inbox)
      await deps.onChainCut?.(trip)
    },
  })
  // Every module that acts on what was written is told through the bus, after the write.
  events.on({ name: 'modules', listener: (event) => modules.dispatch(event) })

  return {
    db,
    repos,
    spaces,
    now,
    after,
    events,
    inbox,
    audit,
    modules,
    access: modules,
    actions,
    graph,
    threads: new ThreadService({
      repos,
      access: modules,
      titleOf: (uri) => modules.objectTitle(uri),
      graph,
      references,
      inbox,
      audit,
      after,
      events,
      now,
    }),
    proposals: new ProposalService({
      db,
      repos,
      actions,
      access: modules,
      inbox,
      audit,
      after,
      events,
      now,
      onAfterCommitError: deps.onAfterCommitError,
    }),
    runs: new WorkRunService({ repos, access: modules, audit, after, events, now }),
    search: new SearchService(repos.search, modules),
    references,
    forgetTag: (spaceId, tagId) =>
      db.transaction(async () => ({
        collections: await repos.docs.forgetTag(spaceId, tagId),
        projects: await repos.projects.forgetTag(spaceId, tagId),
        items: await repos.works.forgetTag(spaceId, tagId),
        folders: await repos.drive.forgetTag(spaceId, tagId),
      })),
  }
}

/**
 * Leaves the notice of a cut chain where a person will find it: the inbox of
 * whoever governs the Space. A Space this host does not have is governed by
 * nobody here, and then the one whose writes were cut is told instead.
 */
async function cutChain(trip: LoopTrip, spaces: SpaceReader, inbox: InboxService): Promise<void> {
  const space = await spaces.space(trip.plan.space_id)
  const recipients = space ? governorAccountIds(space) : [trip.plan.actor.account_id]
  await inbox.loopBreaker(trip, recipients)
}
