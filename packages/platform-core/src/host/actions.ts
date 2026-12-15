/**
 * The actions of the platform: `<domain>.<verb>`, in one catalog for every
 * caller.
 *
 * Whoever asks — a person in an editor, an agent through `communicate`, a
 * client over REST — asks for the same things in the same words. An action is
 * asked of an address (`space:…`, `obj:…`, `project:…`, `proposal:…`) and
 * carries data. What it gives back is data too: the object as it reads, or
 * what a write amounted to. No words of the platform's own are sent; whoever
 * reads a result adds them, in the language of the one who asked.
 *
 * Every action says whether an account may use it on an address right now, and
 * `help` answers with only the actions that account may use. The decision is
 * the permission model's, read fresh each time, so a member removed from a
 * Space is refused before the removal returns.
 *
 * What an action changes is changed by the module that owns the object. The
 * catalog reads what was sent, names the object, and hands both on; the
 * module asks the permission model again before it writes.
 */
import type { ActorContext } from '../account.js'
import { readBlockOps, readPatchMode } from '../collab/module.js'
import { PLATFORM_EVENT } from '../events.js'
import { PlatformError } from '../errors.js'
import type { ProjectionOptions } from '../kernel/modules.js'
import type { Kernel } from '../kernel/index.js'
import { newGrantId } from '../ids.js'
import type { MountedModules } from '../modules/index.js'
import {
  effectivePermissions,
  findSpaceMember,
  impliedLevels,
  movingRefusal,
  previewByTags,
  spaceMoved,
  type ObjectGrant,
  type PermissionContainer,
  type PermissionLevel,
  type SpaceSnapshot,
} from '../permission/index.js'
import {
  DOC_SUGGESTION_STATUSES,
  EXTERNAL_LINK_KINDS,
  EXTERNAL_LINK_PROVIDERS,
  PRIORITIES,
  PROPOSAL_STATUSES,
  VIEW_LAYOUTS,
  WORK_RUN_STATUSES,
  WORK_TYPES,
} from '../storage/index.js'
import type {
  DocSuggestionStatus,
  DocumentRecord,
  DriveNodeRecord,
  ProposalAction,
  ProposalStatus,
  ThreadAnchor,
  WorkItemRecord,
} from '../storage/index.js'
import { ENABLE_PLATFORM, enablePlatformFor, platformIsOn, platformOff } from './enablePlatform.js'
import type { SpaceMigrations } from './migration/index.js'
import { formatCanonicalUri, parseCanonicalUri, spaceUri } from '../uri.js'
import { PLATFORM_MODULES } from '../uri.js'
import type { CanonicalUri, ObjectUri, PlatformModule } from '../uri.js'
import { WorkAccess } from '../work/shared.js'
import type { WebhookService } from '../work/webhook.js'

export const HELP = 'help'
/** How many members `space.members.list` answers with at most. */
const MEMBERS_MAX = 500
/** An account's id, as every table writes it. */
const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
/** The one write a Space that is only a chat still takes: something said in one of its chats, which `im-proto` keeps and not the platform. */
const CHAT_WRITE = 'im.send'
/** How long something said in a chat through the platform may be, in characters. */
const CHAT_TEXT_MAX = 8_000

/** What a parameter of an action is, as `help` tells it: data, and no prose. */
export interface ActionParam {
  name: string
  type: 'string' | 'number' | 'boolean' | 'object' | 'array'
  /** The values a `string` may take, when there is a fixed set of them. */
  values?: readonly string[]
  required?: boolean
}

/** What every action is given: the kernel with its modules, and what the host allows. */
export interface ActionScope {
  readonly kernel: Kernel
  readonly modules: MountedModules
  readonly webhooks: WebhookService
  /** Whether systems on the public web can post reports to this host. */
  readonly publicWebhooks: boolean
  /** The domain this host is the authority under, as every Space it turns the platform on for records it. */
  readonly hostDomain: string
  /** Moves of a Space on this host. `null` when the host lets none. */
  readonly migrations: SpaceMigrations | null
}

type May = (scope: ActionScope, actor: ActorContext, target: CanonicalUri) => Promise<boolean>
type Run = (
  scope: ActionScope,
  actor: ActorContext,
  target: CanonicalUri,
  input: Record<string, unknown>,
) => Promise<unknown>

export interface PlatformAction {
  /** `<domain>.<verb>`. */
  readonly name: string
  /** The kinds of address the action is asked of. */
  readonly targets: readonly CanonicalUri['kind'][]
  /**
   * The modules whose objects the action is asked of, when it is asked of an
   * object and not of every module's.
   */
  readonly modules?: readonly PlatformModule[]
  /** Whether the action changes anything. */
  readonly writes: boolean
  readonly params: readonly ActionParam[]
  /** Whether `actor` may use the action on `target` as things stand. */
  readonly may: May
  /**
   * What `help` shows, when that is narrower than what `run` asks. An action
   * on a proposal is shown while the proposal waits; asked of one that is
   * decided, the service says it is out of date rather than not allowed.
   */
  readonly listed?: May
  readonly run: Run
}

/** One action as `help` lists it. */
export interface ActionListing {
  name: string
  writes: boolean
  params: ActionParam[]
}

/** What `help` answers: what an account may do with one address, and nothing of what it may not. */
export interface ActionHelp {
  target: string
  kind: CanonicalUri['kind']
  /** For a Space: the account's role in it. */
  role?: SpaceSnapshot['members'][number]['role']
  /** For an object or a project: the levels the account holds, from `view` up. */
  permissions?: PermissionLevel[]
  actions: ActionListing[]
}

/** One action as a caller asks for it. */
export interface ActionRequest {
  target: string
  action: string
  input?: unknown
}

interface Def {
  writes: boolean
  params: ActionParam[]
  may: May
  /** What `help` shows, when that is narrower than what `run` asks. */
  listed?: May
  run: Run
}

const LEVELS: readonly PermissionLevel[] = [
  'view',
  'comment',
  'suggest',
  'edit',
  'approve',
  'admin',
]

const param = (
  name: string,
  type: ActionParam['type'],
  extra: { values?: readonly string[]; required?: boolean } = {},
): ActionParam => ({ name, type, ...extra })
const string = (name: string, required?: boolean): ActionParam =>
  param(name, 'string', required ? { required: true } : {})
const choice = (name: string, values: readonly string[]): ActionParam =>
  param(name, 'string', { values: [...values] })

/** The options every module reads a projection by. */
const PROJECTION: ActionParam[] = [
  param('since_version', 'number'),
  param('section_block_id', 'string'),
  param('include', 'array', {
    values: ['suggestions', 'comments', 'backlinks', 'runs', 'external_links'],
  }),
  param('offset', 'number'),
  param('limit', 'number'),
]
/** The rule of a container, as a caller states it. */
const ACCESS: ActionParam[] = [
  param('access_tags', 'array'),
  choice('tag_match_mode', ['any', 'all']),
  choice('default_member_permission', ['view', 'comment', 'suggest', 'edit']),
  param('tag_permissions', 'object'),
]
const ACCESS_FIELDS = [
  'access_tags',
  'tag_match_mode',
  'default_member_permission',
  'tag_permissions',
] as const

// ---- Reading what was sent -------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function text(input: Record<string, unknown>, name: string, max = 500): string {
  const value = input[name]
  if (typeof value !== 'string') throw PlatformError.invalid(name, 'not_a_string')
  if (value.length > max) throw PlatformError.invalid(name, 'too_long')
  return value
}

function whole(input: Record<string, unknown>, name: string): number | undefined {
  const value = input[name]
  if (value === undefined || value === null) return undefined
  if (!Number.isSafeInteger(value)) throw PlatformError.invalid(name, 'not_a_number')
  return value as number
}

/** An id a caller sent: left out, or a short string. */
function optionalId(input: Record<string, unknown>, name: string): string | undefined {
  const value = input[name]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw PlatformError.invalid(name, 'not_an_id')
  return value
}

/** The fields of `input` named, and no others: an address, once read, names what it names. */
function fields(input: Record<string, unknown>, names: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const name of names) if (input[name] !== undefined) out[name] = input[name]
  return out
}

/** The options of a projection, checked before any module is asked. */
function projectionOf(input: Record<string, unknown>): ProjectionOptions {
  const since = whole(input, 'since_version')
  const offset = whole(input, 'offset')
  const limit = whole(input, 'limit')
  if (since !== undefined && since < 0)
    throw PlatformError.invalid('since_version', 'not_a_version')
  if (offset !== undefined && offset < 0) throw PlatformError.invalid('offset', 'not_a_number')
  if (limit !== undefined && limit < 1) throw PlatformError.invalid('limit', 'not_a_number')
  const section = optionalId(input, 'section_block_id')
  const include = input['include']
  if (include !== undefined && !Array.isArray(include))
    throw PlatformError.invalid('include', 'not_a_list_of_sections')
  return {
    ...(since !== undefined ? { since_version: since } : {}),
    ...(section !== undefined ? { section_block_id: section } : {}),
    ...(Array.isArray(include) ? { include: include as ProjectionOptions['include'] } : {}),
    ...(offset !== undefined ? { offset } : {}),
    ...(limit !== undefined ? { limit } : {}),
  }
}

/** The version the caller read, when the caller sent one. */
function versionOption(input: Record<string, unknown>): { expected_version?: number } {
  const version = whole(input, 'expected_version')
  if (version === undefined) return {}
  if (version < 1) throw PlatformError.invalid('expected_version', 'not_a_version')
  return { expected_version: version }
}

/** A field a caller may leave out, set, or set back to nothing with `null`. */
function nullable(input: Record<string, unknown>, name: string): Record<string, unknown> {
  const value = input[name]
  if (value === undefined) return {}
  if (value === null) return { [name]: null }
  if (typeof value !== 'string') throw PlatformError.invalid(name, 'not_a_string')
  return { [name]: value }
}

// ---- Deciding what an address is -------------------------------------------

function address(target: string): CanonicalUri {
  const parsed = parseCanonicalUri(target)
  // The address is the caller's, and is read back to them as it was sent.
  if (!parsed) throw PlatformError.invalid('target', 'not_a_canonical_uri')
  return parsed
}

function objectOf(target: CanonicalUri, modules: readonly PlatformModule[]): ObjectUri {
  if (target.kind !== 'object' || !modules.includes(target.module))
    throw PlatformError.invalid('action', 'not_for_this_target')
  return target
}

/**
 * The Space an address is in, for an account that is in it. Anyone else is
 * told the address is not here, whether it is or not.
 */
async function spaceOf(
  scope: ActionScope,
  actor: ActorContext,
  target: CanonicalUri,
): Promise<SpaceSnapshot> {
  const space = await scope.kernel.spaces.space(target.space_id)
  if (!space || space.deleted || !findSpaceMember(space, actor))
    throw new PlatformError('not_found')
  // A member asking for a Space that has moved is told where it went.
  if (space.moving?.state === 'gone') throw spaceMoved(space.space_id, space.moving)
  return space
}

/** Whether the account owns the Space of an address. A Space moves by its owner, and by nobody else. */
const owns: May = async (scope, actor, target) => {
  const space = await spaceIn(scope, actor, target)
  return !!space && findSpaceMember(space, actor)?.role === 'owner'
}

/** The actions that are of a move itself. Beside what only reads, they are all a Space that is moving out is offered. */
const OF_A_MOVE: ReadonlySet<string> = new Set([
  'space.export_bundle',
  'space.migration_status',
  'space.migration_cancel',
  'space.migration_complete',
])

/**
 * What a move of the Space refuses an account that is in it, or `null`:
 * nothing is asked of a Space that has moved, and nothing is written in one
 * that is moving out. Whoever is not in the Space is told nothing of it here —
 * the action's own question answers them, as it would have.
 */
async function refusedIfMoving(
  scope: ActionScope,
  actor: ActorContext,
  target: CanonicalUri,
  name: string,
  writes: boolean,
): Promise<PlatformError | null> {
  if (OF_A_MOVE.has(name)) return null
  const space = await scope.kernel.spaces.space(target.space_id)
  if (!space || space.deleted || !findSpaceMember(space, actor)) return null
  return movingRefusal(space, writes)
}

/** What a host that moves no Space is asked for one. */
const noMoves = (step: string): PlatformError =>
  new PlatformError('host_capability_unavailable', {
    details: { capability: 'space_migration', step },
  })

/** The Space of an address, when this host has it and the account is in it. */
async function spaceIn(
  scope: ActionScope,
  actor: ActorContext,
  target: CanonicalUri,
): Promise<SpaceSnapshot | undefined> {
  const space = await scope.kernel.spaces.space(target.space_id)
  return space && !space.deleted && findSpaceMember(space, actor) ? space : undefined
}

const inSpace: May = async (scope, actor, target) =>
  (await spaceIn(scope, actor, target)) !== undefined

/** Whether the account administers a Space: its owner or one of its admins, as the permission model decides it with no object named. */
export function administersSpace(actor: ActorContext, space: SpaceSnapshot): boolean {
  return effectivePermissions({
    actor,
    space,
    container: {
      uri: spaceUri(space.space_id),
      access_tags: [],
      tag_match_mode: 'any',
      default_member_permission: 'view',
      tag_permissions: {},
    },
    grants: [],
    required: 'admin',
  }).has('admin')
}

/** Whether the account administers the Space of an address, and is in it. */
async function administers(
  scope: ActionScope,
  actor: ActorContext,
  target: CanonicalUri,
): Promise<boolean> {
  const space = await spaceIn(scope, actor, target)
  return !!space && administersSpace(actor, space)
}

/** Whether the account, being in the Space, holds one of `levels` on what the address names. */
async function mayOn(
  scope: ActionScope,
  actor: ActorContext,
  target: CanonicalUri,
  levels: PermissionLevel | readonly PermissionLevel[],
): Promise<boolean> {
  if (!(await inSpace(scope, actor, target))) return false
  const wanted = typeof levels === 'string' ? [levels] : levels
  const uri = formatCanonicalUri(target)
  for (const level of wanted)
    if (await scope.kernel.access.can(actor, uri, level).catch(() => false)) return true
  return false
}

/** What an account holds on what the address names, from `view` up. */
async function heldOn(
  scope: ActionScope,
  actor: ActorContext,
  target: CanonicalUri,
): Promise<PermissionLevel[]> {
  const held: PermissionLevel[] = []
  for (const level of LEVELS) if (await mayOn(scope, actor, target, level)) held.push(level)
  return held
}

/** The project an address names, in the Space the address names. */
async function projectOf(scope: ActionScope, target: CanonicalUri) {
  const project = await scope.kernel.repos.projects.getProject(
    target.kind === 'project' ? target.project_id : '',
  )
  // A project that is not here, or not in this Space, is not here.
  if (!project || project.space_id !== target.space_id) throw new PlatformError('not_found')
  return project
}

/** What an account holds in a project. An account that is not in its Space holds nothing. */
async function heldInProject(
  scope: ActionScope,
  actor: ActorContext,
  target: CanonicalUri,
): Promise<ReadonlySet<PermissionLevel>> {
  if (!(await inSpace(scope, actor, target))) return new Set()
  return new WorkAccess(scope.kernel).held(actor, await projectOf(scope, target))
}

const holds =
  (levels: readonly PermissionLevel[]): May =>
  async (scope, actor, target) => {
    const held = impliedLevels(
      await heldInProject(scope, actor, target).catch(() => new Set<PermissionLevel>()),
    )
    return levels.some((level) => held.includes(level))
  }

/** The proposal an address names, when the account may read it. */
/** The id of the proposal an address names. Another kind of address is not a proposal's. */
function proposalIdOf(target: CanonicalUri): string {
  if (target.kind !== 'proposal') throw PlatformError.invalid('action', 'not_for_this_target')
  return target.proposal_id
}

/** The proposal an address names, when the account may read it. */
const proposalOf = (scope: ActionScope, actor: ActorContext, target: CanonicalUri) =>
  scope.kernel.proposals.get(actor, proposalIdOf(target))

// ---- The catalog -----------------------------------------------------------

export class ActionCatalog {
  private readonly byName = new Map<string, PlatformAction>()

  constructor(readonly actions: readonly PlatformAction[]) {
    for (const action of actions) {
      // Two actions of one name is the catalog's own mistake.
      if (this.byName.has(action.name)) throw new TypeError(`Two actions named ${action.name}`)
      this.byName.set(action.name, action)
    }
  }

  get(name: string): PlatformAction | undefined {
    return this.byName.get(name)
  }

  private askedOf(action: PlatformAction, target: CanonicalUri): boolean {
    if (!action.targets.includes(target.kind)) return false
    return !action.modules || (target.kind === 'object' && action.modules.includes(target.module))
  }

  /** The actions an account may use on one address, in the order of the catalog. */
  async usable(
    scope: ActionScope,
    actor: ActorContext,
    target: CanonicalUri,
  ): Promise<PlatformAction[]> {
    const usable: PlatformAction[] = []
    // A Space that is only a chat has nothing of the platform written in it: what would write there is not offered.
    const on = await platformIsOn(scope.kernel, target.space_id)
    // Of a Space that has moved only where it went is asked; of one that is moving out, only what reads it and what is
    // of the move.
    const moving = (await scope.kernel.spaces.space(target.space_id))?.moving
    const offered = (action: PlatformAction): boolean => {
      if (!moving) return true
      if (moving.state === 'gone') return action.name === 'space.migration_status'
      return moving.state === 'leaving' && (OF_A_MOVE.has(action.name) || !action.writes)
    }
    for (const action of this.actions) {
      if (!this.askedOf(action, target)) continue
      if (!offered(action)) continue
      if (!on && action.writes && action.name !== ENABLE_PLATFORM && action.name !== CHAT_WRITE)
        continue
      if (await (action.listed ?? action.may)(scope, actor, target).catch(() => false))
        usable.push(action)
    }
    return usable
  }

  /** What an account may do with one address, in data. */
  async help(scope: ActionScope, actor: ActorContext, target: string): Promise<ActionHelp> {
    const parsed = address(target)
    // Whoever is not in the Space is told the address is not here, as any read would tell them.
    const space = await spaceOf(scope, actor, parsed)
    const help: ActionHelp = { target, kind: parsed.kind, actions: [] }
    if (parsed.kind === 'space') help.role = findSpaceMember(space, actor)?.role
    else if (parsed.kind === 'object') help.permissions = await heldOn(scope, actor, parsed)
    else if (parsed.kind === 'project') {
      help.permissions = impliedLevels(await heldInProject(scope, actor, parsed))
    }
    help.actions = (await this.usable(scope, actor, parsed)).map(({ name, writes, params }) => ({
      name,
      writes,
      params: params.map((at) => ({ ...at })),
    }))
    return help
  }

  /**
   * Carries out one action. The address is read before anything is asked of
   * a module, and an action that is not for such an address is refused.
   */
  async run(scope: ActionScope, actor: ActorContext, request: ActionRequest): Promise<unknown> {
    if (typeof request.action !== 'string' || !request.action)
      throw PlatformError.invalid('action', 'required')
    if (typeof request.target !== 'string')
      throw PlatformError.invalid('target', 'not_a_canonical_uri')
    const target = address(request.target)
    if (request.action === HELP) return this.help(scope, actor, request.target)
    const action = this.byName.get(request.action)
    // An action there is not is refused as such, and says nothing about the address.
    if (!action) throw PlatformError.invalid('action', 'unknown_action')
    if (!this.askedOf(action, target)) throw PlatformError.invalid('action', 'not_for_this_target')
    // A Space that is moving out is read and not written to, and one that has moved is not here. Whoever is in it is
    // told so, and not merely refused.
    const moving = await refusedIfMoving(scope, actor, target, action.name, action.writes)
    if (moving) throw moving
    // The answer `help` gives is the answer here. Whoever is not in the Space is told the
    // address is not here, as `help` tells them; whoever is in it and may not, is refused.
    if (!(await action.may(scope, actor, target).catch(() => false)))
      throw (await inSpace(scope, actor, target))
        ? PlatformError.denied(action.name)
        : new PlatformError('not_found')
    // Nothing is written where the platform is off: a Space that is only a chat has nothing to write to — but it is a chat.
    if (
      action.writes &&
      action.name !== ENABLE_PLATFORM &&
      action.name !== CHAT_WRITE &&
      !(await platformIsOn(scope.kernel, target.space_id))
    )
      throw platformOff(target.space_id)
    if (request.input !== undefined && !isRecord(request.input))
      throw PlatformError.invalid('input', 'not_an_object')
    return action.run(scope, actor, target, isRecord(request.input) ? request.input : {})
  }
}

const space = (verb: string, def: Def): PlatformAction => ({
  ...def,
  name: `space.${verb}`,
  targets: ['space'],
})
const object = (modules: readonly PlatformModule[], name: string, def: Def): PlatformAction => ({
  ...def,
  name,
  targets: ['object'],
  modules,
})
const project = (name: string, def: Def): PlatformAction => ({
  ...def,
  name,
  targets: ['project'],
})
const proposal = (verb: string, def: Def): PlatformAction => ({
  ...def,
  name: `proposal.${verb}`,
  targets: ['proposal'],
})

type ObjectAddress = ObjectUri
type ObjectRun = (
  scope: ActionScope,
  actor: ActorContext,
  target: ObjectAddress,
  input: Record<string, unknown>,
) => Promise<unknown>

/** Reading what an address names: whoever may see it. */
const read = (
  modules: readonly PlatformModule[],
  name: string,
  params: ActionParam[],
  run: ObjectRun,
): PlatformAction =>
  object(modules, name, {
    writes: false,
    params,
    may: (scope, actor, target) => mayOn(scope, actor, target, 'view'),
    run: (scope, actor, target, input) => run(scope, actor, objectOf(target, modules), input),
  })

/** A write on an object, by whoever holds one of `levels` on it. The module asks again before it writes. */
const write = (
  modules: readonly PlatformModule[],
  name: string,
  levels: readonly PermissionLevel[],
  params: ActionParam[],
  run: ObjectRun,
): PlatformAction =>
  object(modules, name, {
    writes: true,
    params,
    may: (scope, actor, target) => mayOn(scope, actor, target, levels),
    run: (scope, actor, target, input) => run(scope, actor, objectOf(target, modules), input),
  })

type ProjectAddress = Extract<CanonicalUri, { kind: 'project' }>
type ProjectRun = (
  scope: ActionScope,
  actor: ActorContext,
  target: ProjectAddress,
  input: Record<string, unknown>,
) => Promise<unknown>

/** The address a project action was asked of. Another kind of address is not a project's. */
function projectAddress(target: CanonicalUri): ProjectAddress {
  if (target.kind !== 'project') throw PlatformError.invalid('action', 'not_for_this_target')
  return target
}

/** A write asked of a project, by whoever holds one of `levels` in it. */
const inProject = (
  name: string,
  levels: readonly PermissionLevel[],
  params: ActionParam[],
  run: ProjectRun,
): PlatformAction =>
  project(name, {
    writes: true,
    params,
    may: holds(levels),
    run: (scope, actor, target, input) => run(scope, actor, projectAddress(target), input),
  })

/** Something read from a project, by whoever may see it. */
const ofProject = (name: string, params: ActionParam[], run: ProjectRun): PlatformAction =>
  project(name, {
    writes: false,
    params,
    may: holds(['view']),
    run: (scope, actor, target, input) => run(scope, actor, projectAddress(target), input),
  })

// ---- What an action answers ------------------------------------------------

const docSummary = (record: DocumentRecord) => ({
  uri: formatCanonicalUri({
    kind: 'object',
    module: 'doc',
    space_id: record.space_id,
    object_id: record.doc_id,
  }),
  doc_id: record.doc_id,
  title: record.title,
  kind: record.kind,
  version: record.version,
  updated_at: record.updated_at,
})

const itemSummary = (item: WorkItemRecord) => ({
  uri: formatCanonicalUri({
    kind: 'object',
    module: 'work',
    space_id: item.space_id,
    object_id: item.item_id,
  }),
  item_id: item.item_id,
  item_key: item.item_key,
  project_uri: formatCanonicalUri({
    kind: 'project',
    space_id: item.space_id,
    project_id: item.project_id,
  }),
  body_doc_uri: formatCanonicalUri({
    kind: 'object',
    module: 'doc',
    space_id: item.space_id,
    object_id: item.description_doc_id,
  }),
  title: item.title,
  status: item.status,
  status_category: item.status_category,
  priority: item.priority,
  assignee_ids: item.assignee_ids,
  version: item.version,
  updated_at: item.updated_at,
})

const nodeSummary = (node: DriveNodeRecord) => ({
  uri: formatCanonicalUri({
    kind: 'object',
    module: 'drive',
    space_id: node.space_id,
    object_id: node.node_id,
  }),
  node_id: node.node_id,
  kind: node.kind,
  name: node.name,
  mime_type: node.mime_type,
  size_bytes: node.size_bytes,
  version: node.version,
  sha256: node.latest_sha256,
  parent_id: node.parent_id,
  updated_at: node.updated_at,
})

/** The container rule of a thing, under the address it is asked by. */
function containerOf(
  spaceId: string,
  module: 'doc' | 'drive' | 'work',
  id: string,
  rule: {
    access_tags: readonly string[]
    tag_match_mode: 'any' | 'all'
    default_member_permission: 'view' | 'comment' | 'suggest' | 'edit'
    tag_permissions: Readonly<Record<string, PermissionLevel>>
  },
): PermissionContainer {
  return {
    uri:
      module === 'work'
        ? formatCanonicalUri({ kind: 'project', space_id: spaceId, project_id: id })
        : formatCanonicalUri({ kind: 'object', module, space_id: spaceId, object_id: id }),
    access_tags: rule.access_tags,
    tag_match_mode: rule.tag_match_mode,
    default_member_permission: rule.default_member_permission,
    tag_permissions: rule.tag_permissions,
  }
}

/** The levels an account holds on one object of a Space, from `view` up. */
async function levelsOn(
  scope: ActionScope,
  actor: ActorContext,
  uri: string,
): Promise<PermissionLevel[]> {
  const held: PermissionLevel[] = []
  for (const level of LEVELS)
    if (await scope.kernel.access.can(actor, uri, level).catch(() => false)) held.push(level)
  return held
}

/** The rooms of a Space this account may see, each with what the account may do in it. */
async function roomsOf(scope: ActionScope, actor: ActorContext, space: SpaceSnapshot) {
  const rooms = []
  for (const child of space.children) {
    const uri = formatCanonicalUri({
      kind: 'object',
      module: 'im',
      space_id: space.space_id,
      object_id: child.room_id,
    })
    // A room the account may not see is left out, and is not counted.
    const permissions = await levelsOn(scope, actor, uri)
    if (!permissions.length) continue
    rooms.push({
      uri,
      room_id: child.room_id,
      name: child.name,
      kind: child.kind,
      host_node_id: child.host_node_id,
      permissions,
    })
  }
  return rooms
}

/** Everything of a Space a Tag can be matched against, with the rule each thing is seen by. */
async function resourcesOf(scope: ActionScope, space: SpaceSnapshot) {
  // The Space's chats are not among these: a chat is said by the preview
  // itself, once, by the rule the Space states for it (see `previewByTags`).
  const { kernel } = scope
  const resources: { uri: string; container: PermissionContainer }[] = []
  for (const collection of await kernel.repos.docs.listCollections(space.space_id))
    resources.push({
      uri: `collection:${collection.collection_id}`,
      container: containerOf(space.space_id, 'doc', collection.collection_id, collection),
    })
  // A page outside every collection is under the Space's own rule, which no
  // Tag narrows: every Tag sees it, as the tree shows it beside the rest.
  for (const page of await kernel.repos.docs.listDocuments(space.space_id, null, [
    'page',
    'template',
  ]))
    resources.push({
      uri: formatCanonicalUri({
        kind: 'object',
        module: 'doc',
        space_id: space.space_id,
        object_id: page.doc_id,
      }),
      container: containerOf(space.space_id, 'doc', page.doc_id, {
        access_tags: [],
        tag_match_mode: 'any',
        default_member_permission: 'edit',
        tag_permissions: {},
      }),
    })
  for (const project of await kernel.repos.projects.listProjects(space.space_id))
    resources.push({
      uri: formatCanonicalUri({
        kind: 'project',
        space_id: space.space_id,
        project_id: project.project_id,
      }),
      container: containerOf(space.space_id, 'work', project.project_id, project),
    })
  for (const node of await kernel.repos.drive.listChildren(space.space_id, null))
    resources.push({
      uri: formatCanonicalUri({
        kind: 'object',
        module: 'drive',
        space_id: space.space_id,
        object_id: node.node_id,
      }),
      container: containerOf(space.space_id, 'drive', node.node_id, node),
    })
  return resources
}

/** Reads the Tags a preview is asked for. A Tag the Space does not have is refused. */
function tagsOf(space: SpaceSnapshot, asked: unknown): string[] {
  if (!Array.isArray(asked) || !asked.every((each) => typeof each === 'string'))
    throw PlatformError.invalid('tag_ids', 'expected_tag_ids')
  const known = new Set(space.tags.map(({ tag_id }) => tag_id))
  const tagIds = [...new Set(asked as string[])]
  if (!tagIds.every((tag) => known.has(tag))) throw PlatformError.invalid('tag_ids', 'unknown_tag')
  return tagIds
}

/** Reads an object grant as a Space admin states it, and writes it. */
async function writeGrant(
  scope: ActionScope,
  actor: ActorContext,
  space: SpaceSnapshot,
  input: Record<string, unknown>,
): Promise<ObjectGrant> {
  const object = parseCanonicalUri(text(input, 'object_uri', 256))
  // A grant is on one object, in this Space, and on nothing else.
  if (!object || object.kind !== 'object' || object.space_id !== space.space_id)
    throw PlatformError.invalid('object_uri', 'not_an_object_uri')
  const principal_type = input['principal_type']
  if (principal_type !== 'account' && principal_type !== 'tag' && principal_type !== 'public_link')
    throw PlatformError.invalid('principal_type', 'unknown_value')
  const principal_id = text(input, 'principal_id', 256)
  // A grant names a Tag the Space has, or an account by its id.
  if (principal_type === 'tag' && !space.tags.some(({ tag_id }) => tag_id === principal_id))
    throw PlatformError.invalid('principal_id', 'unknown_tag')
  const permission = input['permission']
  if (typeof permission !== 'string' || !LEVELS.includes(permission as PermissionLevel))
    throw PlatformError.invalid('permission', 'unknown_value')
  const mode = input['override_mode'] ?? 'grant'
  if (mode !== 'grant' && mode !== 'restrict')
    throw PlatformError.invalid('override_mode', 'unknown_value')
  const expires = input['expires_at']
  if (
    expires !== undefined &&
    expires !== null &&
    (typeof expires !== 'string' || !Number.isFinite(Date.parse(expires)))
  )
    throw PlatformError.invalid('expires_at', 'not_a_time')
  const grant: ObjectGrant = {
    grant_id: newGrantId(),
    space_id: space.space_id,
    object_uri: formatCanonicalUri(object),
    principal_type,
    principal_id,
    override_mode: mode,
    permission: permission as PermissionLevel,
    expires_at: typeof expires === 'string' ? new Date(expires).toISOString() : null,
    created_by: actor.account_id,
    created_at: scope.kernel.now().toISOString(),
  }
  await scope.kernel.after.run(async (schedule) => {
    await scope.kernel.repos.grants.put(grant)
    await scope.kernel.audit.record({
      actor,
      space_id: space.space_id,
      action: 'grant.set',
      target_uri: grant.object_uri,
      after: JSON.stringify({
        grant_id: grant.grant_id,
        principal_type,
        permission,
        override_mode: mode,
      }),
    })
    schedule(() => {
      scope.modules.doc.docs.live?.onAccessChanged?.(space.space_id)
    })
  })
  return grant
}

/** Opens a discussion on an object and says the first thing in it. */
async function commentOn(
  scope: ActionScope,
  actor: ActorContext,
  target: CanonicalUri,
  body: string,
  anchor?: ThreadAnchor | null,
) {
  const uri = formatCanonicalUri(target)
  const thread = await scope.kernel.threads.open(actor, {
    space_id: target.space_id,
    object_uri: uri,
    ...(anchor ? { anchor } : {}),
  })
  return { thread, comment: await scope.kernel.threads.comment(actor, thread.thread_id, body) }
}

/** A document's discussions, with the anchor as kept and where it falls in the document now. */
async function docDiscussions(
  scope: ActionScope,
  actor: ActorContext,
  target: ObjectUri,
) {
  const uri = formatCanonicalUri(target)
  const threads = await scope.kernel.threads.listThreads(actor, uri)
  return {
    threads: await Promise.all(
      threads.map(async (thread) => {
        const found = await scope.modules.doc.docs.passage(target.object_id, thread.anchor)
        return {
          thread,
          comments: await scope.kernel.threads.listComments(actor, thread.thread_id),
          anchor: thread.anchor,
          passage: thread.anchor
            ? {
                block_id: thread.anchor.block_id,
                from: found?.from ?? null,
                to: found?.to ?? null,
                status: !found ? 'orphaned' : found.from === null ? 'block_only' : 'attached',
              }
            : null,
        }
      }),
    ),
  }
}

/** The discussions on an object, each with what was said in it. */
async function discussions(scope: ActionScope, actor: ActorContext, uri: string) {
  const threads = await scope.kernel.threads.listThreads(actor, uri)
  return {
    threads: await Promise.all(
      threads.map(async (thread) => ({
        thread,
        comments: await scope.kernel.threads.listComments(actor, thread.thread_id),
      })),
    ),
  }
}

/** The version the caller read is not the object's: the caller is told the one it is. */
async function stale(record: { version: number } | undefined): Promise<PlatformError> {
  if (!record) return new PlatformError('not_found')
  return new PlatformError('block_or_version_conflict', { details: { version: record.version } })
}

const around = (scope: ActionScope, actor: ActorContext, uri: string) =>
  scope.kernel.graph.graph(parseCanonicalUri(uri)!.space_id, uri, (other) =>
    scope.kernel.access.can(actor, other, 'view').catch(() => false),
  )

const WORK_FIELDS = [
  'type',
  'title',
  'priority',
  'assignee_ids',
  'cycle_id',
  'parent_item_id',
  'tag_ids',
  'custom_fields',
  'due_at',
] as const

/** The actions of the platform. */
export function platformActions(): ActionCatalog {
  return new ActionCatalog([
    // ---- The Space ---------------------------------------------------------
    space('enable_platform', {
      writes: true,
      params: [param('modules', 'array')],
      // Who governs a Space turns its platform on, as on the host's own route. Whoever else is in it is not told it is not there.
      may: async (scope, actor, target) =>
        (await inSpace(scope, actor, target)) && administers(scope, actor, target),
      run: async (scope, actor, target, input) => {
        const { config, enabled } = await enablePlatformFor(
          scope.kernel,
          actor,
          target.space_id,
          input['modules'],
          scope.hostDomain,
        )
        return {
          space_id: target.space_id,
          enabled,
          enabled_modules: JSON.parse(config.enabled_modules_json) as PlatformModule[],
        }
      },
    }),
    // ---- Moves of a Space, by whoever owns it ----------------------------------------------

    space('export_bundle', {
      writes: true,
      params: [],
      may: owns,
      run: async (scope, actor, target) => {
        if (!scope.migrations) throw noMoves('export')
        return scope.migrations.exportSpaceToFile(actor, target.space_id)
      },
    }),
    space('migration_status', {
      writes: false,
      params: [],
      may: owns,
      run: async (scope, actor, target) => ({
        space_id: target.space_id,
        state: 'here',
        ...(scope.migrations ? await scope.migrations.status(actor, target.space_id) : {}),
      }),
    }),
    space('migration_cancel', {
      writes: true,
      params: [],
      may: owns,
      run: async (scope, actor, target) => {
        if (!scope.migrations) throw noMoves('cancel')
        await scope.migrations.cancelExport(actor, target.space_id)
        return scope.migrations.status(actor, target.space_id)
      },
    }),
    space('migration_complete', {
      writes: true,
      may: owns,
      params: [
        string('signature', true),
        param('key', 'object', { required: true }),
        string('kid', true),
      ],
      run: async (scope, actor, target, input) => {
        if (!scope.migrations) throw noMoves('complete')
        const key = input['key']
        if (!isRecord(key)) throw PlatformError.invalid('key', 'not_a_signing_key')
        const note = await scope.migrations.completeExport(actor, target.space_id, {
          signature: text(input, 'signature', 16_384),
          key: key as unknown as Parameters<SpaceMigrations['completeExport']>[2]['key'],
          kid: text(input, 'kid', 128),
        })
        // Where the Space went, for whoever asks. The receipt itself stays with the host, and is shown by its refusals.
        return {
          space_id: target.space_id,
          state: 'gone',
          to: note.to,
          from: note.from,
          moved_at: note.issued_at,
        }
      },
    }),

    space('info', {
      writes: false,
      params: [],
      may: inSpace,
      run: async (scope, actor, target) => {
        const space = await spaceOf(scope, actor, target)
        const config = await scope.kernel.repos.spaceConfigs.get(space.space_id)
        return {
          space_id: space.space_id,
          name: space.name,
          host_node_id: space.host_node_id,
          host_domain: config?.host_domain ?? null,
          enabled_modules: config ? (JSON.parse(config.enabled_modules_json) as string[]) : [],
          role: findSpaceMember(space, actor)?.role ?? null,
          tags: space.tags,
          members_visible: space.members_visible,
        }
      },
    }),
    space('members.list', {
      writes: false,
      params: [],
      may: async (scope, actor, target) => {
        const space = await spaceIn(scope, actor, target)
        return !!space && (space.members_visible || administers(scope, actor, target))
      },
      run: async (scope, actor, target) => {
        const space = await spaceOf(scope, actor, target)
        // Who is in a Space is the Space's to say. Whoever hides its members still tells its admins.
        if (!space.members_visible && !(await administers(scope, actor, target)))
          throw PlatformError.denied('view')
        return {
          members: space.members.slice(0, MEMBERS_MAX).map((member) => ({
            account_id: member.actor,
            role: member.role,
            tag_ids: member.tag_ids,
            node_id: member.node_id,
          })),
        }
      },
    }),
    space('members.describe', {
      writes: false,
      params: [param('account_ids', 'array', { required: true })],
      may: inSpace,
      // Names the accounts the caller already reads in a Space — the author of a comment, of a suggestion, of a
      // notice — and nobody else: who is in a Space stays the Space's to say (`members.list`). Only what anybody
      // may read of an account is said.
      run: async (scope, actor, target, input) => {
        const space = await spaceOf(scope, actor, target)
        const ids = input['account_ids']
        if (
          !Array.isArray(ids) ||
          ids.length > MEMBERS_MAX ||
          !ids.every((id) => typeof id === 'string' && ACCOUNT_ID.test(id))
        )
          throw PlatformError.invalid('account_ids', 'not_a_list_of_account_ids')
        const inIt = new Set(space.members.map((member) => member.actor))
        const accounts: unknown[] = []
        for (const account_id of new Set(ids as string[])) {
          if (!inIt.has(account_id)) continue
          const found = await scope.kernel.repos.accounts.getAccount(account_id)
          if (!found) continue
          accounts.push({
            account_id: found.account_id,
            handle: found.handle,
            home_domain: found.home_domain,
            display_name: found.display_name,
            avatar_url: found.avatar_url,
          })
        }
        return { accounts }
      },
    }),
    space('tree', {
      writes: false,
      params: [],
      may: inSpace,
      run: async (scope, actor, target) => {
        const { kernel, modules } = scope
        const space = await spaceOf(scope, actor, target)
        const grants = await kernel.repos.grants.list(space.space_id)
        const collections = []
        for (const collection of await kernel.repos.docs.listCollections(space.space_id)) {
          // A collection the account may not see is still shown if the account holds an explicit
          // grant on at least one document inside it; otherwise it is left out whole.
          const seen = effectivePermissions({
            actor,
            space,
            container: containerOf(space.space_id, 'doc', collection.collection_id, collection),
            grants,
            required: 'view',
          }).has('view')
          const documents = (
            await modules.doc.docs.listForTree(actor, space.space_id, collection.collection_id)
          ).map(docSummary)
          if (!seen && documents.length === 0) continue
          collections.push({
            collection_id: collection.collection_id,
            name: collection.name,
            default_member_permission: collection.default_member_permission,
            documents,
          })
        }
        const projects = []
        for (const project of await modules.work.projects.listProjects(actor, space.space_id)) {
          const address = {
            kind: 'project' as const,
            space_id: space.space_id,
            project_id: project.project_id,
          }
          projects.push({
            uri: formatCanonicalUri(address),
            project_id: project.project_id,
            project_key: project.project_key,
            name: project.name,
            permissions: impliedLevels(await new WorkAccess(kernel).held(actor, project)),
          })
        }
        const drive = []
        for (const node of await modules.drive.drive.list(actor, { space_id: space.space_id })) {
          drive.push({
            ...nodeSummary(node),
            permissions: await levelsOn(scope, actor, nodeSummary(node).uri),
          })
        }
        return {
          space_id: space.space_id,
          name: space.name,
          rooms: await roomsOf(scope, actor, space),
          collections,
          pages: (await modules.doc.docs.listForTree(actor, space.space_id, null)).map(docSummary),
          projects,
          drive,
        }
      },
    }),
    space('search', {
      writes: false,
      params: [
        string('q', true),
        param('modules', 'array'),
        param('limit', 'number'),
        param('prefix_last', 'boolean'),
      ],
      may: inSpace,
      run: async (scope, actor, target, input) => {
        await spaceOf(scope, actor, target)
        const modules = input['modules']
        if (
          modules !== undefined &&
          (!Array.isArray(modules) ||
            !modules.every(
              (each) =>
                typeof each === 'string' && PLATFORM_MODULES.includes(each as PlatformModule),
            ))
        )
          throw PlatformError.invalid('modules', 'not_a_list_of_modules')
        const prefix = input['prefix_last']
        if (prefix !== undefined && typeof prefix !== 'boolean')
          throw PlatformError.invalid('prefix_last', 'not_a_boolean')
        return scope.kernel.search.search(actor, {
          space_id: target.space_id,
          q: text(input, 'q', 500),
          ...(Array.isArray(modules) ? { modules: modules as PlatformModule[] } : {}),
          ...(whole(input, 'limit') !== undefined ? { limit: whole(input, 'limit')! } : {}),
          ...(prefix !== undefined ? { prefix_last: prefix } : {}),
        })
      },
    }),
    space('list_rooms', {
      writes: false,
      params: [],
      may: inSpace,
      run: async (scope, actor, target) => ({
        rooms: await roomsOf(scope, actor, await spaceOf(scope, actor, target)),
      }),
    }),
    space('proposal.list', {
      writes: false,
      params: [choice('status', PROPOSAL_STATUSES), string('reviewer_id')],
      may: inSpace,
      run: async (scope, actor, target, input) => {
        await spaceOf(scope, actor, target)
        const status = input['status']
        if (status !== undefined && !PROPOSAL_STATUSES.includes(status as ProposalStatus))
          throw PlatformError.invalid('status', 'unknown_value')
        return {
          proposals: await scope.kernel.proposals.list(actor, target.space_id, {
            ...(status !== undefined ? { status: status as ProposalStatus } : {}),
            ...(optionalId(input, 'reviewer_id') !== undefined
              ? { reviewer_id: optionalId(input, 'reviewer_id') }
              : {}),
          }),
        }
      },
    }),
    space('doc.create', {
      writes: true,
      params: [
        string('title', true),
        string('markdown'),
        string('collection_id'),
        string('parent_doc_id'),
        string('kind'),
      ],
      // Where the page goes decides who may make it, and that is read when the page is made.
      may: inSpace,
      run: async (scope, actor, target, input) => {
        await spaceOf(scope, actor, target)
        return docSummary(
          await scope.modules.doc.docs.create(actor, {
            ...fields(input, ['markdown', 'collection_id', 'parent_doc_id', 'kind']),
            space_id: target.space_id,
            title: text(input, 'title', 200),
          }),
        )
      },
    }),
    space('project.list', {
      writes: false,
      params: [],
      may: inSpace,
      run: async (scope, actor, target) => {
        const space = await spaceOf(scope, actor, target)
        return {
          projects: (await scope.modules.work.projects.listProjects(actor, space.space_id)).map(
            (project) => ({
              uri: formatCanonicalUri({
                kind: 'project',
                space_id: space.space_id,
                project_id: project.project_id,
              }),
              project_id: project.project_id,
              project_key: project.project_key,
              name: project.name,
            }),
          ),
        }
      },
    }),
    space('project.create', {
      writes: true,
      params: [
        string('project_key', true),
        string('name', true),
        string('description'),
        ...ACCESS,
        param('workflow', 'array'),
        param('custom_schema', 'array'),
      ],
      may: (scope, actor, target) => administers(scope, actor, target),
      run: async (scope, actor, target, input) => {
        const space = await spaceOf(scope, actor, target)
        const project = await scope.modules.work.projects.createProject(actor, {
          ...fields(input, [...ACCESS_FIELDS, 'description', 'workflow', 'custom_schema']),
          space_id: space.space_id,
          project_key: input['project_key'],
          name: input['name'],
        })
        return {
          uri: formatCanonicalUri({
            kind: 'project',
            space_id: project.space_id,
            project_id: project.project_id,
          }),
          ...project,
        }
      },
    }),
    space('drive.create_folder', {
      writes: true,
      params: [string('name', true), string('parent_id'), ...ACCESS],
      // At the root every member may make a folder; inside one, whoever may edit the folder it goes in.
      may: inSpace,
      run: async (scope, actor, target, input) => {
        await spaceOf(scope, actor, target)
        const parent = nullable(input, 'parent_id')
        const name = input['name']
        if (typeof name !== 'string') throw PlatformError.invalid('name', 'not_a_string')
        return nodeSummary(
          await scope.modules.drive.drive.createFolder(actor, {
            ...fields(input, ACCESS_FIELDS),
            ...parent,
            space_id: target.space_id,
            name,
          }),
        )
      },
    }),
    space('drive.list', {
      writes: false,
      params: [string('parent_id')],
      may: inSpace,
      run: async (scope, actor, target, input) => {
        await spaceOf(scope, actor, target)
        const parent = nullable(input, 'parent_id')
        return {
          nodes: (
            await scope.modules.drive.drive.list(actor, {
              space_id: target.space_id,
              ...(typeof parent['parent_id'] === 'string'
                ? { parent_id: parent['parent_id'] }
                : {}),
            })
          ).map(nodeSummary),
        }
      },
    }),
    space('preview_by_tags', {
      writes: false,
      params: [param('tag_ids', 'array', { required: true })],
      may: (scope, actor, target) => administers(scope, actor, target),
      run: async (scope, actor, target, input) => {
        const space = await spaceOf(scope, actor, target)
        const tagIds = tagsOf(space, input['tag_ids'])
        return {
          tag_ids: tagIds,
          entries: previewByTags(
            space,
            tagIds,
            await resourcesOf(scope, space),
            await scope.kernel.repos.grants.list(space.space_id),
          ),
        }
      },
    }),
    space('grant.set', {
      writes: true,
      params: [
        string('object_uri', true),
        choice('principal_type', ['account', 'tag', 'public_link']),
        string('principal_id', true),
        choice('permission', LEVELS),
        choice('override_mode', ['grant', 'restrict']),
        string('expires_at'),
      ],
      may: (scope, actor, target) => administers(scope, actor, target),
      run: async (scope, actor, target, input) =>
        writeGrant(scope, actor, await spaceOf(scope, actor, target), input),
    }),
    space('grant.list', {
      writes: false,
      params: [string('object_uri')],
      may: (scope, actor, target) => administers(scope, actor, target),
      run: async (scope, actor, target, input) => {
        const space = await spaceOf(scope, actor, target)
        const uri = optionalId(input, 'object_uri')
        const grants = await scope.kernel.repos.grants.list(space.space_id)
        return { grants: uri ? grants.filter((grant) => grant.object_uri === uri) : grants }
      },
    }),
    space('webhook.register', {
      writes: true,
      params: [choice('provider', EXTERNAL_LINK_PROVIDERS)],
      may: async (scope, actor, target) =>
        scope.publicWebhooks && administers(scope, actor, target),
      run: async (scope, actor, target, input) =>
        scope.webhooks.register(actor, {
          space_id: (await spaceOf(scope, actor, target)).space_id,
          provider: text(input, 'provider', 32),
        }),
    }),
    space('webhook.unregister', {
      writes: true,
      params: [choice('provider', EXTERNAL_LINK_PROVIDERS)],
      may: async (scope, actor, target) =>
        scope.publicWebhooks && administers(scope, actor, target),
      run: async (scope, actor, target, input) => ({
        removed: await scope.webhooks.unregister(actor, {
          space_id: (await spaceOf(scope, actor, target)).space_id,
          provider: text(input, 'provider', 32),
        }),
      }),
    }),

    // ---- Documents ---------------------------------------------------------
    read(['doc'], 'doc.read', PROJECTION, (scope, actor, target, input) =>
      scope.modules.doc.projectObject(actor, formatCanonicalUri(target), projectionOf(input)),
    ),
    read(
      ['doc'],
      'doc.suggestion.list',
      [choice('status', DOC_SUGGESTION_STATUSES)],
      async (scope, actor, target, input) => {
        const status = input['status']
        if (
          status !== undefined &&
          !DOC_SUGGESTION_STATUSES.includes(status as DocSuggestionStatus)
        )
          throw PlatformError.invalid('status', 'unknown_value')
        return {
          suggestions: await scope.modules.doc.docs.suggestions(
            actor,
            target.object_id,
            status as DocSuggestionStatus | undefined,
          ),
        }
      },
    ),
    write(
      ['doc'],
      'doc.patch_blocks',
      ['suggest', 'edit'],
      [
        param('ops', 'array', { required: true }),
        choice('mode', ['direct', 'suggestion']),
        param('expected_version', 'number'),
        string('linked_uri'),
      ],
      async (scope, actor, target, input) => {
        const { docs } = scope.modules.doc
        // What the blocks are is read before anything is asked of the document.
        const ops = readBlockOps(input['ops'])
        const mode = readPatchMode(input['mode'])
        const linked = nullable(input, 'linked_uri')
        const result = await docs.patch(actor, target.object_id, {
          ops,
          mode,
          ...versionOption(input),
          ...linked,
        })
        // The document moved on from the version the caller read: nothing was written.
        if (!result) throw await stale(await docs.get(target.object_id))
        return { uri: formatCanonicalUri(target), mode, ...result, ops: ops.length }
      },
    ),
    write(
      ['doc'],
      'doc.comment',
      ['comment'],
      [string('text', true), param('anchor', 'object')],
      async (scope, actor, target, input) => {
        const body = text(input, 'text', 10_000)
        const asked = input['anchor']
        if (asked === undefined || asked === null)
          return commentOn(scope, actor, target, body)
        if (!isRecord(asked)) throw PlatformError.invalid('anchor', 'not_an_object')
        const blockId = asked['block_id']
        if (typeof blockId !== 'string') throw PlatformError.invalid('anchor', 'not_a_block')
        const from = whole(asked, 'from')
        const to = whole(asked, 'to')
        const quote = asked['quote_text']
        if (quote !== undefined && typeof quote !== 'string')
          throw PlatformError.invalid('anchor', 'not_a_string')
        const anchor = await scope.modules.doc.docs.anchor(target.object_id, {
          block_id: text({ block_id: blockId }, 'block_id', 128),
          ...(from === undefined ? {} : { from }),
          ...(to === undefined ? {} : { to }),
          ...(typeof quote === 'string'
            ? { quote_text: text({ quote_text: quote }, 'quote_text', 2_000) }
            : {}),
        })
        return commentOn(scope, actor, target, body, anchor)
      },
    ),
    write(
      ['doc'],
      'doc.rename',
      ['edit'],
      [string('title', true)],
      async (scope, actor, target, input) =>
        docSummary(
          await scope.modules.doc.docs.rename(
            actor,
            target.object_id,
            text(input, 'title', 10_000),
          ),
        ),
    ),
    read(['doc'], 'doc.comments', [], (scope, actor, target) =>
      docDiscussions(scope, actor, target),
    ),
    write(
      ['doc'],
      'doc.comment.resolve',
      ['comment'],
      [string('thread_id', true)],
      async (scope, actor, target, input) => {
        const threadId = text(input, 'thread_id', 64)
        const thread = await scope.kernel.repos.threads.getThread(threadId)
        if (!thread || thread.object_uri !== formatCanonicalUri(target))
          throw new PlatformError('not_found')
        return scope.kernel.threads.setStatus(actor, threadId, 'resolved')
      },
    ),
    write(
      ['doc'],
      'doc.suggestion.decide',
      // Whoever may suggest may take their own suggestion back; the document asks whose it is.
      ['suggest', 'approve'],
      [
        string('suggestion_id', true),
        choice('decision', ['accept', 'reject']),
        param('expected_version', 'number'),
      ],
      async (scope, actor, target, input) => {
        // The decision is one of two things, and never whatever was sent.
        const decision = input['decision']
        if (decision !== 'accept' && decision !== 'reject')
          throw PlatformError.invalid('decision', 'unknown_value')
        const result = await scope.modules.doc.docs.decide(
          actor,
          target.object_id,
          text(input, 'suggestion_id', 64),
          decision === 'accept' ? 'accepted' : 'rejected',
          versionOption(input),
        )
        if (!result) throw await stale(await scope.modules.doc.docs.get(target.object_id))
        return { uri: formatCanonicalUri(target), ...result }
      },
    ),
    read(['doc'], 'doc.links', [], async (scope, actor, target) => {
      const uri = formatCanonicalUri(target)
      return {
        edges: await around(scope, actor, uri),
        external: await scope.kernel.repos.externalLinks.list(target.space_id, uri),
      }
    }),

    // ---- Work items --------------------------------------------------------
    read(['work'], 'work.read', PROJECTION, (scope, actor, target, input) =>
      scope.modules.work.projectObject(actor, formatCanonicalUri(target), projectionOf(input)),
    ),
    write(
      ['work'],
      'work.update',
      ['edit'],
      [
        choice('type', WORK_TYPES),
        string('title'),
        choice('priority', PRIORITIES),
        param('assignee_ids', 'array'),
        string('cycle_id'),
        string('parent_item_id'),
        param('tag_ids', 'array'),
        param('custom_fields', 'object'),
        string('due_at'),
        param('expected_version', 'number'),
      ],
      async (scope, actor, target, input) =>
        itemSummary(
          await scope.modules.work.items.update(actor, target.object_id, {
            ...fields(input, WORK_FIELDS),
            ...versionOption(input),
          }),
        ),
    ),
    write(
      ['work'],
      'work.transition',
      ['edit'],
      [string('status', true), param('expected_version', 'number'), param('force', 'boolean')],
      async (scope, actor, target, input) => {
        const force = input['force']
        if (force !== undefined && typeof force !== 'boolean')
          throw PlatformError.invalid('force', 'not_a_boolean')
        const result = await scope.modules.work.items.transition(
          actor,
          target.object_id,
          input['status'],
          {
            ...versionOption(input),
            ...(force !== undefined ? { force } : {}),
          },
        )
        return { ...itemSummary(result.item), blocked_by_open: result.blocked_by_open }
      },
    ),
    write(
      ['work'],
      'work.move',
      ['edit'],
      [string('status'), string('before_item_id'), param('expected_version', 'number')],
      async (scope, actor, target, input) =>
        itemSummary(
          await scope.modules.work.items.move(actor, target.object_id, {
            ...fields(input, ['status']),
            ...nullable(input, 'before_item_id'),
            ...versionOption(input),
          }),
        ),
    ),
    write(
      ['work'],
      'work.comment',
      ['comment'],
      [string('text', true)],
      (scope, actor, target, input) => commentOn(scope, actor, target, text(input, 'text', 10_000)),
    ),
    read(['work'], 'work.comments', [], (scope, actor, target) =>
      discussions(scope, actor, formatCanonicalUri(target)),
    ),
    write(
      ['work'],
      'work.progress.upsert',
      ['comment'],
      [
        string('run_id'),
        string('title'),
        choice('status', WORK_RUN_STATUSES),
        string('phase_label'),
        string('summary'),
        param('artifacts', 'array'),
        param('step', 'object'),
      ],
      async (scope, actor, target, input) => {
        // A run is named to be brought up to date; without one, a run is started and needs a title.
        const runId = optionalId(input, 'run_id')
        const targetUri = formatCanonicalUri(target)
        if (runId) {
          const existing = await scope.kernel.repos.runs.getRun(runId)
          if (!existing || existing.target_uri !== targetUri) throw new PlatformError('not_found')
        }
        const run = runId
          ? await scope.kernel.runs.update(
              actor,
              runId,
              fields(input, ['status', 'phase_label', 'summary', 'artifacts']),
            )
          : await scope.kernel.runs.start(actor, {
              space_id: target.space_id,
              target_uri: targetUri,
              title: text(input, 'title', 200),
              ...fields(input, ['status', 'phase_label', 'external_session_ref', 'artifacts']),
            })
        const step = input['step']
        if (step === undefined || step === null) return { run }
        if (!isRecord(step)) throw PlatformError.invalid('step', 'not_an_object')
        const reported = await scope.kernel.runs.step(actor, run.run_id, {
          ...fields(step, ['step_id', 'seq', 'status', 'detail']),
          label: text(step, 'label', 200),
        })
        return { run, step: reported }
      },
    ),
    write(
      ['work'],
      'work.link.add',
      ['comment'],
      [
        string('external_ref', true),
        string('url', true),
        choice('provider', EXTERNAL_LINK_PROVIDERS),
        choice('kind', EXTERNAL_LINK_KINDS),
        string('title'),
        string('status'),
        param('meta', 'object'),
      ],
      async (scope, actor, target, input) =>
        scope.modules.work.items.addExternalLink(actor, {
          ...fields(input, ['provider', 'kind', 'title', 'status', 'meta']),
          item_id: target.object_id,
          external_ref: input['external_ref'],
          url: input['url'],
        }),
    ),
    write(
      ['work'],
      'work.link.remove',
      ['comment'],
      [string('ext_link_id', true)],
      async (scope, actor, target, input) => {
        const extLinkId = text(input, 'ext_link_id', 64)
        const existing = await scope.kernel.repos.externalLinks.get(extLinkId)
        if (!existing || existing.object_uri !== formatCanonicalUri(target))
          throw new PlatformError('not_found')
        return {
          removed: await scope.modules.work.items.removeExternalLink(actor, extLinkId),
        }
      },
    ),
    write(
      ['work'],
      'work.block',
      ['comment'],
      [string('blocker_item_id', true)],
      async (scope, actor, target, input) =>
        scope.modules.work.items.block(actor, target.object_id, text(input, 'blocker_item_id', 64)),
    ),
    write(
      ['work'],
      'work.unblock',
      ['comment'],
      [string('blocker_item_id', true)],
      async (scope, actor, target, input) => ({
        removed: await scope.modules.work.items.unblock(
          actor,
          target.object_id,
          text(input, 'blocker_item_id', 64),
        ),
      }),
    ),
    read(['work'], 'work.links', [], (scope, actor, target) =>
      scope.modules.work.items.links(actor, target.object_id),
    ),
    write(
      ['doc', 'work'],
      'proposal.create',
      ['suggest'],
      [
        string('title', true),
        string('summary'),
        param('actions', 'array', { required: true }),
        param('reviewer_ids', 'array', { required: true }),
      ],
      async (scope, actor, target, input) => {
        const actions = input['actions']
        // A proposal is only asked for with actions, each of which a module carries out.
        if (!Array.isArray(actions) || !actions.length || !actions.every(isRecord))
          throw PlatformError.invalid('actions', 'not_a_list_of_actions')
        const reviewers = input['reviewer_ids']
        if (!Array.isArray(reviewers) || !reviewers.every((id) => typeof id === 'string'))
          throw PlatformError.invalid('reviewer_ids', 'not_a_list_of_account_ids')
        const summary = nullable(input, 'summary')['summary']
        const proposal = await scope.kernel.proposals.create(actor, {
          space_id: target.space_id,
          title: text(input, 'title', 200),
          ...(typeof summary === 'string' ? { summary } : {}),
          primary_uri: formatCanonicalUri(target),
          actions: actions as ProposalAction[],
          reviewer_ids: reviewers as string[],
        })
        return {
          uri: formatCanonicalUri({
            kind: 'proposal',
            space_id: proposal.space_id,
            proposal_id: proposal.proposal_id,
          }),
          ...proposal,
        }
      },
    ),

    // ---- Projects ----------------------------------------------------------
    ofProject('project.info', [], async (scope, actor, target) => {
      const info = await scope.modules.work.projects.projectInfo(actor, target.project_id)
      return {
        uri: formatCanonicalUri(target),
        project: info.project,
        cycles: info.cycles,
        permissions: info.permissions,
      }
    }),
    inProject(
      'project.update',
      ['admin'],
      [string('name'), string('description'), ...ACCESS],
      (scope, actor, target, input) =>
        scope.modules.work.projects.updateProject(
          actor,
          target.project_id,
          fields(input, ['name', 'description', ...ACCESS_FIELDS]),
        ),
    ),
    ofProject(
      'work.list',
      [
        param('status', 'array'),
        string('assignee_id'),
        string('cycle_id'),
        string('parent_item_id'),
        choice('type', WORK_TYPES),
        choice('priority', PRIORITIES),
        string('reporter_id'),
        param('archived', 'boolean'),
        param('limit', 'number'),
      ],
      async (scope, actor, target, input) => {
        const status = input['status']
        if (status !== undefined && !Array.isArray(status))
          throw PlatformError.invalid('status', 'not_a_list')
        const parent = input['parent_item_id']
        if (parent !== undefined && parent !== 'none' && typeof parent !== 'string')
          throw PlatformError.invalid('parent_item_id', 'not_an_id')
        return {
          items: (
            await scope.modules.work.items.list(actor, {
              project_id: target.project_id,
              ...fields(input, [
                'assignee_id',
                'cycle_id',
                'type',
                'priority',
                'reporter_id',
                'limit',
              ]),
              ...(status !== undefined ? { status: status as string[] } : {}),
              ...(parent !== undefined ? { parent_item_id: parent as string | 'none' } : {}),
              ...(typeof input['archived'] === 'boolean' ? { archived: input['archived'] } : {}),
            })
          ).map(itemSummary),
        }
      },
    ),
    inProject(
      'work.create',
      ['edit'],
      [
        string('title', true),
        choice('type', WORK_TYPES),
        string('markdown'),
        choice('priority', PRIORITIES),
        param('assignee_ids', 'array'),
        string('cycle_id'),
        string('parent_item_id'),
        param('tag_ids', 'array'),
        param('custom_fields', 'object'),
        string('due_at'),
        string('source_uri'),
      ],
      async (scope, actor, target, input) =>
        itemSummary(
          await scope.modules.work.items.create(actor, {
            ...fields(input, [...WORK_FIELDS, 'markdown', 'source_uri']),
            project_id: target.project_id,
            title: input['title'],
          }),
        ),
    ),
    ofProject('cycle.list', [], async (scope, actor, target) => ({
      cycles: await scope.modules.work.projects.listCycles(actor, target.project_id),
    })),
    inProject(
      'cycle.create',
      ['admin'],
      [
        string('name', true),
        choice('kind', ['cycle', 'milestone']),
        choice('status', ['planned', 'active', 'completed']),
        string('starts_at'),
        string('ends_at'),
      ],
      (scope, actor, target, input) =>
        scope.modules.work.projects.createCycle(actor, {
          ...fields(input, ['kind', 'status', 'starts_at', 'ends_at']),
          project_id: target.project_id,
          name: input['name'],
        }),
    ),
    ofProject('view.list', [], async (scope, actor, target) => ({
      views: await scope.modules.work.projects.listViews(actor, target.project_id),
    })),
    inProject(
      'view.save',
      ['view'],
      [
        string('view_id'),
        string('name', true),
        choice('layout', VIEW_LAYOUTS),
        param('filter', 'object'),
        param('group_by', 'string'),
        param('sort', 'array'),
        choice('visibility', ['private', 'space']),
      ],
      (scope, actor, target, input) =>
        scope.modules.work.projects.saveView(actor, {
          ...fields(input, ['view_id', 'layout', 'filter', 'group_by', 'sort', 'visibility']),
          project_id: target.project_id,
          name: input['name'],
        }),
    ),

    // ---- The drive ---------------------------------------------------------
    read(['drive'], 'drive.read', PROJECTION, (scope, actor, target, input) =>
      scope.modules.drive.projectObject(actor, formatCanonicalUri(target), projectionOf(input)),
    ),
    read(['drive'], 'drive.list', [], async (scope, actor, target) => ({
      // What is inside the folder, for whoever may see the folder.
      nodes: (
        await scope.modules.drive.drive.list(actor, {
          space_id: target.space_id,
          parent_id: target.object_id,
        })
      ).map(nodeSummary),
    })),
    read(['drive'], 'drive.links', [], (scope, actor, target) =>
      scope.modules.drive.drive.links(actor, target.object_id),
    ),
    write(
      ['drive'],
      'drive.create_folder',
      ['edit'],
      [string('name', true), ...ACCESS],
      async (scope, actor, target, input) =>
        nodeSummary(
          await scope.modules.drive.drive.createFolder(actor, {
            ...fields(input, ACCESS_FIELDS),
            space_id: target.space_id,
            parent_id: target.object_id,
            name: input['name'],
          }),
        ),
    ),
    write(
      ['drive'],
      'drive.archive_from_im',
      ['edit'],
      [string('sha256', true), string('name', true), string('mime_type'), string('source_uri')],
      async (scope, actor, target, input) =>
        nodeSummary(
          await scope.modules.drive.drive.archiveFromIm(actor, {
            ...fields(input, ['mime_type', 'source_uri']),
            space_id: target.space_id,
            parent_id: target.object_id,
            sha256: input['sha256'],
            name: input['name'],
          }),
        ),
    ),
    write(
      ['drive'],
      'drive.update',
      ['edit'],
      [string('name'), string('parent_id'), ...ACCESS],
      async (scope, actor, target, input) =>
        nodeSummary(
          await scope.modules.drive.drive.update(actor, target.object_id, {
            ...fields(input, ACCESS_FIELDS),
            ...nullable(input, 'name'),
            ...nullable(input, 'parent_id'),
          }),
        ),
    ),
    write(['drive'], 'drive.remove', ['edit'], [], (scope, actor, target) =>
      scope.modules.drive.drive.remove(actor, target.object_id),
    ),

    // ---- Chats -------------------------------------------------------------
    read(['im'], 'im.read', PROJECTION, (scope, actor, target, input) =>
      scope.modules.im.projectObject(actor, formatCanonicalUri(target), projectionOf(input)),
    ),
    read(
      ['im'],
      'im.messages',
      [param('since_seq', 'number'), param('limit', 'number')],
      (scope, actor, target, input) =>
        scope.modules.im.messages(actor, formatCanonicalUri(target), {
          ...(whole(input, 'since_seq') !== undefined
            ? { since_seq: whole(input, 'since_seq')! }
            : {}),
          ...(whole(input, 'limit') !== undefined ? { limit: whole(input, 'limit')! } : {}),
        }),
    ),
    write(
      ['im'],
      CHAT_WRITE,
      ['comment'],
      [string('text', true)],
      async (scope, actor, target, input) => {
        const uri = formatCanonicalUri(target)
        const said = text(input, 'text', CHAT_TEXT_MAX)
        if (!said.trim()) throw PlatformError.invalid('text', 'empty')
        const message = await scope.modules.im.say(actor, uri, said)
        if (await platformIsOn(scope.kernel, target.space_id)) {
          await scope.kernel.references.index({
            space_id: target.space_id,
            source_uri: uri,
            text: said,
            relation: 'mentions',
            created_by: actor.account_id,
          })
        }
        // Told of as every write is, so that the chat open elsewhere reads again. The words stay in the chat.
        await scope.kernel.events.emit({
          event_type: PLATFORM_EVENT.IM_MESSAGE,
          actor,
          space_id: target.space_id,
          object_uri: uri,
          payload: { seq: message.seq },
        })
        return { message }
      },
    ),
    read(['im'], 'im.links', [], async (scope, actor, target) => {
      const uri = formatCanonicalUri(target)
      return {
        edges: await around(scope, actor, uri),
        external: await scope.kernel.repos.externalLinks.list(target.space_id, uri),
      }
    }),

    // ---- Proposals ---------------------------------------------------------
    proposal('read', {
      writes: false,
      params: [],
      may: (scope, actor, target) =>
        proposalOf(scope, actor, target).then(
          () => true,
          () => false,
        ),
      run: async (scope, actor, target) => {
        const found = await proposalOf(scope, actor, target)
        return { uri: formatCanonicalUri(target), ...found }
      },
    }),
    ...(['approve', 'request_changes', 'reject'] as const).map((verb) =>
      proposal(verb, {
        writes: true,
        params: [string('note')],
        may: mayDecide,
        // One that is decided is not decided again: `help` stops showing it, and asking is answered as out of date.
        listed: async (scope, actor, target) =>
          (await proposalOf(scope, actor, target).catch(() => undefined))?.status === 'pending' &&
          mayDecide(scope, actor, target),
        run: async (scope, actor, target, input) => {
          const decision =
            verb === 'approve' ? 'approved' : verb === 'reject' ? 'rejected' : 'changes_requested'
          const note = nullable(input, 'note')['note']
          const decided = await scope.kernel.proposals.decide(
            actor,
            proposalIdOf(target),
            decision,
            typeof note === 'string' ? note : null,
          )
          return { uri: formatCanonicalUri(target), ...decided }
        },
      }),
    ),
    proposal('withdraw', {
      writes: true,
      params: [],
      // Only whoever wrote a proposal takes it back; one that is decided is out of date.
      may: async (scope, actor, target) =>
        (await proposalOf(scope, actor, target).catch(() => undefined))?.proposer_id ===
        actor.account_id,
      listed: async (scope, actor, target) =>
        (await proposalOf(scope, actor, target).catch(() => undefined))?.status === 'pending' &&
        (await proposalOf(scope, actor, target).catch(() => undefined))?.proposer_id ===
          actor.account_id,
      run: async (scope, actor, target) => {
        const withdrawn = await scope.kernel.proposals.withdraw(actor, proposalIdOf(target))
        return { uri: formatCanonicalUri(target), ...withdrawn }
      },
    }),
  ])
}

/** Whoever wrote a proposal does not decide it, and deciding asks for the approval capability on what the proposal is about. */
const mayDecide: May = async (scope, actor, target) => {
  const found = await proposalOf(scope, actor, target).catch(() => undefined)
  return (
    !!found &&
    found.proposer_id !== actor.account_id &&
    scope.kernel.access.can(actor, found.primary_uri, 'approve').catch(() => false)
  )
}
