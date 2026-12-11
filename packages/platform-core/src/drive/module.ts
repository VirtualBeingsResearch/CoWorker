/**
 * The `drive` module.
 *
 * It answers for its objects — folders and files — the questions everyone
 * asks of a module: what an account may do with one, what to call one, and
 * how it reads. It listens for nothing. A file is not written through the
 * platform's own channels, and nothing written elsewhere changes one.
 */
import type { ActorContext } from '../account.js'
import type {
  CanonicalProjection,
  ObjectCardSummary,
  PlatformModuleContext,
  ProjectionOptions,
  SpaceModule,
} from '../kernel/modules.js'
import type { PermissionLevel } from '../permission/model.js'
import { parseObjectUri, withoutRoutingHint } from '../uri.js'
import { DriveService, type DriveLimits } from './service.js'

export interface DriveModuleOptions {
  /** How much a Space's drive holds. A host sets this; the defaults are generous. */
  limits?: Partial<DriveLimits>
  now?: () => Date
}

export class DriveModule implements SpaceModule {
  readonly id = 'drive' as const
  readonly drive: DriveService

  constructor(ctx: PlatformModuleContext, options: DriveModuleOptions = {}) {
    this.drive = new DriveService(ctx, options)
  }

  async projectObject(
    actor: ActorContext,
    uri: string,
    options: ProjectionOptions,
  ): Promise<CanonicalProjection> {
    return this.drive.project(actor, uri, options)
  }

  async resolveCardSummary(uri: string, actor: ActorContext): Promise<ObjectCardSummary> {
    return this.drive.card(actor, uri)
  }

  async checkAccess(actor: ActorContext, uri: string, action: PermissionLevel): Promise<boolean> {
    return this.drive.mayWithUri(actor, uri, action)
  }

  async objectTitle(uri: string): Promise<string | null> {
    const object = parseObjectUri(withoutRoutingHint(uri))
    if (object?.module !== 'drive') return null
    const node = await this.drive.node(object.space_id, object.object_id).catch(() => undefined)
    return node ? node.name : null
  }
}
