/**
 * What a module of the platform is, and the few that there are.
 *
 * A module owns the objects of one kind (`im`, `doc`, `work`, `drive`). It is
 * the only code that knows what its objects are and where each one hangs, so
 * it is asked two things by everyone else: what an account may do with one of
 * its objects, and what to call one of them on a card.
 *
 * The registry hands a question about an object to the module that owns it,
 * by the module its canonical URI names. A URI of a module that is not
 * mounted is nobody's object: it is answered `not_found`, and never by
 * guessing.
 */
import type { Hono } from 'hono'
import type { ActorContext } from '../account.js'
import { PlatformError } from '../errors.js'
import type { PermissionLevel } from '../permission/model.js'
import type { SpaceReader } from '../permission/spaceSource.js'
import type { PlatformRepositories } from '../storage/store.js'
import type { SqlDatabase } from '../storage/sql.js'
import {
  formatCanonicalUri,
  parseCanonicalUri,
  parseObjectUri,
  spaceIdOf,
  withoutRoutingHint,
} from '../uri.js'
import { PLATFORM_MODULES, type PlatformModule } from '../uri.js'
import type { AfterCommit } from './afterCommit.js'
import type { AuditRecorder } from './audit.js'
import type { DomainEventBus, DomainEventEnvelope } from './events.js'
import type { ObjectGraphService, ReferenceIndexer } from './graph.js'
import type { InboxService } from './inbox.js'
import type { WorkRunService } from './runs.js'
import type { ThreadService } from './threads.js'

export const PROJECTION_DEFAULT_LIMIT = 3000
export const PROJECTION_MAX_LIMIT = 10000

export interface ProjectionOptions {
  /** Only what changed since this version, with a block of room around it. */
  since_version?: number
  /** Only the part of the object from this block on. */
  section_block_id?: string
  include?: Array<'suggestions' | 'comments' | 'backlinks' | 'runs' | 'external_links'>
  offset?: number
  /** Characters of body at most. `3000` unless asked otherwise, and never more than `10000`. */
  limit?: number
}

/**
 * An object as every collaborator reads it, person or agent: structured data
 * and Markdown, and no prose of the platform's own. Whoever asks for it adds
 * the words that explain it, in the language of the one who asked.
 */
export interface CanonicalProjection {
  /** Host-free and canonical: `obj:<module>:<space_id>:<object_id>`. */
  object_uri: string
  module: PlatformModule
  /** For a document, the number of its latest persisted update. */
  version: number
  etag: string
  frontmatter: Record<string, unknown>
  body_markdown: string
  mode: 'full' | 'diff'
  truncated: boolean
  total_chars: number
  next_offset?: number
}

export interface ObjectCardStatus {
  label: string
  tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger'
}

export type ObjectCardState = 'ok' | 'forbidden' | 'not_found'

/**
 * Cuts what is read to a page, ending it at the end of a line where it can.
 * The same cut for every module, so that a page of one object is read like a
 * page of any other.
 */
export function paginate(
  whole: string,
  options: ProjectionOptions,
): Pick<CanonicalProjection, 'body_markdown' | 'truncated' | 'total_chars' | 'next_offset'> {
  const limit = Math.min(
    Math.max(1, options.limit ?? PROJECTION_DEFAULT_LIMIT),
    PROJECTION_MAX_LIMIT,
  )
  const offset = Math.max(0, options.offset ?? 0)
  if (offset >= whole.length && offset > 0) throw PlatformError.invalid('offset', 'beyond_the_end')
  let end = Math.min(whole.length, offset + limit)
  if (end < whole.length) {
    // A page ends between lines when there is one to end at in its last third.
    const line = whole.lastIndexOf('\n', end)
    if (line > offset + Math.floor(limit / 3)) end = line
  }
  const page = whole.slice(offset, end)
  return {
    body_markdown: page,
    truncated: end < whole.length,
    total_chars: whole.length,
    ...(end < whole.length ? { next_offset: end + (whole[end] === '\n' ? 1 : 0) } : {}),
  }
}

/**
 * The two things any object can have beside it — what refers to it, and what
 * it has to do with other systems — as the sections of `include` that ask for
 * them. A link to an object the account may not see is left out, and so is
 * the fact that it is there. It is data: no words of the platform's own.
 */
export async function referenceSections(
  ctx: PlatformModuleContext,
  actor: ActorContext,
  uri: string,
  include: ProjectionOptions['include'],
): Promise<string[]> {
  const spaceId = spaceIdOf(uri)
  if (!spaceId) return []
  const sections: string[] = []
  for (const section of include ?? []) {
    if (section === 'backlinks') {
      const edges = await ctx.graph.graph(spaceId, uri, (other) =>
        ctx.access.can(actor, other, 'view').catch(() => false),
      )
      sections.push(
        [
          '<!-- backlinks -->',
          ...edges.map(
            (edge) =>
              `- ${edge.direction} ${edge.relation} ${edge.other_uri} by=${edge.created_by} at=${edge.created_at}${edge.context_snippet ? ` : ${edge.context_snippet}` : ''}`,
          ),
        ].join('\n'),
      )
    }
    if (section === 'external_links') {
      const links = await ctx.repos.externalLinks.list(spaceId, uri)
      sections.push(
        [
          '<!-- external_links -->',
          ...links.map(
            (link) =>
              `- ${link.kind} ${link.provider} ${link.external_ref} status=${link.status} ${link.title} | ${link.url}`,
          ),
        ].join('\n'),
      )
    }
  }
  return sections
}

/**
 * What a reference to an object shows: a card in a message, a comment or a
 * document. An account that may not see the object gets `forbidden`, and with
 * it nothing else: not its title, and not whether it is there at all.
 */
export interface ObjectCardSummary {
  object_uri: string
  state: ObjectCardState
  module?: PlatformModule
  title?: string
  subtitle?: string
  status?: ObjectCardStatus
  badges?: string[]
  security_tier?: 'tier1_workspace' | 'tier2_e2ee'
  updated_at?: string
}

/** What a module is given to work with: the kernel, and nothing of the host's own. */
export interface PlatformModuleContext {
  readonly db: SqlDatabase
  readonly repos: PlatformRepositories
  /** The `im-proto` Spaces, which are the one authority on members, roles and Tags. */
  readonly spaces: SpaceReader
  /** Writes in one transaction, and schedules what follows the commit. */
  readonly after: AfterCommit
  readonly events: DomainEventBus
  readonly inbox: InboxService
  readonly audit: AuditRecorder
  /** What an account may do with an object, whichever module owns it. */
  readonly access: ObjectAccess
  /** The references between objects, of every module. A module adds to them and reads them. */
  readonly graph: Pick<ObjectGraphService, 'link' | 'unlink' | 'graph' | 'remove'>
  /** Records, as links, what the texts a module writes name. */
  readonly references: ReferenceIndexer
  /** The progress of work on any object, and the discussions on any object. */
  readonly runs: Pick<WorkRunService, 'list' | 'steps'>
  readonly threads: Pick<ThreadService, 'listThreads' | 'listComments'>
  readonly modules: ModuleRegistry
  readonly now: () => Date
}

/** Answers what an account may do with one object, whichever module owns it. */
export interface ObjectAccess {
  can(actor: ActorContext, uri: string, required: PermissionLevel): Promise<boolean>
}

export interface SpaceModule {
  readonly id: PlatformModule
  /** Adds the module's routes under `/platform/v1`. A module may have none yet. */
  registerRoutes?(app: Hono, ctx: PlatformModuleContext): void
  /**
   * The object as `actor` reads it. What it shows of other objects is what
   * that account may see, and an account that may not see the object itself
   * is refused here.
   */
  projectObject(
    actor: ActorContext,
    uri: string,
    options: ProjectionOptions,
  ): Promise<CanonicalProjection>
  /** The card of one of the module's objects, for one account. */
  resolveCardSummary(uri: string, actor: ActorContext): Promise<ObjectCardSummary>
  checkAccess(actor: ActorContext, uri: string, action: PermissionLevel): Promise<boolean>
  /**
   * What an object is called. No account is decided here: a caller uses it
   * for an account that may see the object, and never otherwise.
   */
  objectTitle?(uri: string): Promise<string | null>
  /** Acts on what was written, in a module or another one. Runs after that write is committed. */
  onDomainEvent?(event: DomainEventEnvelope): Promise<void>
}

export interface RegistryOptions {
  /** Told when a module failed to answer for one URI of a batch. The others are still answered. */
  onError?: (error: unknown, uri: string) => void
}

export class ModuleRegistry implements ObjectAccess {
  private readonly modules = new Map<PlatformModule, SpaceModule>()

  constructor(private readonly options: RegistryOptions = {}) {}

  /** Mounts a module. Mounting a module that is mounted is the host's mistake. */
  register(module: SpaceModule): this {
    if (this.modules.has(module.id)) throw new TypeError(`The module ${module.id} is mounted twice`)
    this.modules.set(module.id, module)
    return this
  }

  get(module: PlatformModule): SpaceModule | undefined {
    return this.modules.get(module)
  }

  /** The mounted modules, in the order the URI scheme names them. */
  list(): SpaceModule[] {
    return PLATFORM_MODULES.flatMap((module) => {
      const mounted = this.modules.get(module)
      return mounted ? [mounted] : []
    })
  }

  /** The object a URI names, canonical, or `null` when it names none. */
  private objectOf(uri: string): string | null {
    const object = parseObjectUri(withoutRoutingHint(uri))
    return object ? formatCanonicalUri(object) : null
  }

  /** The module that owns the object a URI names, when that module is mounted. */
  ownerOf(uri: string): SpaceModule | undefined {
    const object = parseObjectUri(withoutRoutingHint(uri))
    return object ? this.modules.get(object.module) : undefined
  }

  can(actor: ActorContext, uri: string, required: PermissionLevel): Promise<boolean> {
    const owner = this.ownerOf(uri)
    if (owner) return owner.checkAccess(actor, uri, required)
    const canonical = parseCanonicalUri(withoutRoutingHint(uri))
    if (canonical?.kind === 'project') {
      const work = this.modules.get('work')
      return work ? work.checkAccess(actor, uri, required) : Promise.resolve(false)
    }
    // An object of a module that is not mounted is nobody to let anyone do anything with.
    return Promise.resolve(false)
  }

  async objectTitle(uri: string): Promise<string | null> {
    const object = this.objectOf(uri)
    return object ? ((await this.ownerOf(object)?.objectTitle?.(object)) ?? null) : null
  }

  /**
   * The cards of several objects, in the order they were asked for and each
   * once. One that cannot be answered does not keep the others from being.
   */
  async resolveCards(uris: readonly string[], actor: ActorContext): Promise<ObjectCardSummary[]> {
    // Each object once, as the object itself: a passage of it and a link copied
    // from another host are the same card.
    const asked = [...new Set(uris.map((uri) => this.objectOf(uri) ?? uri))]
    return Promise.all(
      asked.map(async (uri) => {
        const owner = this.ownerOf(uri)
        if (!owner) return { object_uri: uri, state: 'not_found' as const }
        try {
          return await owner.resolveCardSummary(uri, actor)
        } catch (error) {
          this.options.onError?.(error, uri)
          return { object_uri: uri, state: 'not_found' as const }
        }
      }),
    )
  }

  /** Tells every module that acts on events, each on its own. */
  async dispatch(event: DomainEventEnvelope): Promise<void> {
    const acting = this.list().filter((module) => module.onDomainEvent)
    await Promise.all(
      acting.map((module) =>
        module.onDomainEvent!(event).catch((error: unknown) =>
          this.options.onError?.(error, event.object_uri),
        ),
      ),
    )
  }
}
