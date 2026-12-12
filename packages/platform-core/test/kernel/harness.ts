/**
 * A kernel on a real store, for the tests of the kernel's services.
 *
 * The store is SQLite in a directory made for the test and opened the way a
 * host opens it. What stands in for the modules is `TestModule`: the objects
 * of the Space are there, with whatever permission each test hands out.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Hono } from 'hono'
import { openSqliteStore } from '../../../platform-storage-sqlite/src/index.js'
import { actorOf, type AccountRecord, type ActorContext } from '../../src/account.js'
import {
  createKernel,
  type DomainEventEnvelope,
  type Kernel,
  type ListenerFailure,
  type LoopBreakerLimits,
  type ObjectAccess,
  type ObjectCardSummary,
  type SpaceModule,
} from '../../src/kernel/index.js'
import {
  permissionImplies,
  type PermissionLevel,
  type SpaceReader,
  type SpaceSnapshot,
} from '../../src/permission/index.js'
import { ACCOUNT_ID_PATTERN } from '../../src/ids.js'
import { withoutRoutingHint } from '../../src/uri.js'
import type { PlatformModule } from '../../src/uri.js'

export const NODE = 'im_9xK2mPqR7vLw'
export const SPACE = 'team'
export const DOC = 'obj:doc:team:doc_01HZX0DOC0000000000000'
export const ITEM = 'obj:work:team:wrk_01HZX0ITEM00000000000'
export const FILE = 'obj:drive:team:drv_01HZX0FILE000000000000'

const at = '2026-12-12T09:00:00.000Z'

/**
 * An account whose id ends in `SUFFIX`. A suffix may only use the characters
 * a ULID is written with: an account id is told from something else by them.
 */
const account = (suffix: string, kind: AccountRecord['kind'], handle: string): AccountRecord => {
  const account_id = `acc_01HZX0${suffix}${'0'.repeat(20 - suffix.length)}`
  if (!ACCOUNT_ID_PATTERN.test(account_id)) throw new Error(`Not an account id: ${account_id}`)
  return {
    account_id,
    handle,
    home_domain: 'team-a.com',
    home_platform_node_id: NODE,
    kind,
    display_name: handle,
    avatar_url: null,
    status: 'active',
    merged_into_id: null,
    created_at: at,
    updated_at: at,
  }
}

export const NICK = account('NCK', 'human', 'nick')
export const ADMIN = account('ADMN', 'human', 'admin')
export const OTHER = account('PEER', 'human', 'peer')
export const AGENT = account('AGNT', 'agent', 'coworker-agnt')
export const AGENT2 = account('AGT2', 'agent', 'coworker-agt2')
export const OUTSIDER = account('STRNGR', 'human', 'strngr')

export const actor = (account: AccountRecord): ActorContext => actorOf(account)

const ROLES = new Map<string, SpaceSnapshot['members'][number]['role']>([
  [NICK.account_id, 'owner'],
  [ADMIN.account_id, 'admin'],
  [OTHER.account_id, 'member'],
  [AGENT.account_id, 'member'],
  [AGENT2.account_id, 'member'],
])

const SNAPSHOT: SpaceSnapshot = {
  space_id: SPACE,
  name: 'Core Engineering Space',
  host_node_id: NODE,
  room_state_version: 1,
  deleted: false,
  owner_member_id: `${NICK.account_id}@${NODE}`,
  members_visible: true,
  tags: [{ tag_id: 'tag_core', name: '#核心研发' }],
  members: [NICK, ADMIN, OTHER, AGENT, AGENT2].map((account) => ({
    member_id: `${account.account_id}@${NODE}`,
    actor: account.account_id,
    node_id: NODE,
    role: ROLES.get(account.account_id)!,
    tag_ids: [],
  })),
  children: [],
}

/** What the modules would answer, by what each test handed out. */
export class TestAccess implements ObjectAccess {
  private readonly held = new Map<string, Set<PermissionLevel>>()

  /** Lets an account hold `levels` on an object. */
  allow(accountId: string, uri: string, ...levels: PermissionLevel[]): this {
    const key = `${accountId}\n${withoutRoutingHint(uri)}`
    this.held.set(key, new Set([...(this.held.get(key) ?? []), ...levels]))
    return this
  }

  /** Removes every capability an account held on an object. */
  revoke(accountId: string, uri: string): this {
    this.held.delete(`${accountId}\n${withoutRoutingHint(uri)}`)
    return this
  }

  async can(actor: ActorContext, uri: string, required: PermissionLevel): Promise<boolean> {
    const held = this.held.get(`${actor.account_id}\n${withoutRoutingHint(uri)}`)
    return [...(held ?? [])].some((level) => permissionImplies(level, required))
  }
}

/** A module that owns the objects of its kind and answers from `access`. */
export class TestModule implements SpaceModule {
  readonly titles = new Map<string, string>()
  /** What the module was told of, by `onDomainEvent`. */
  readonly told: DomainEventEnvelope[] = []
  failFor: string | undefined

  constructor(
    readonly id: PlatformModule,
    private readonly access: TestAccess,
  ) {}

  registerRoutes(_app: Hono): void {}

  async projectObject(): Promise<never> {
    throw new Error('Not a thing this module does in a test')
  }

  async resolveCardSummary(uri: string, actor: ActorContext): Promise<ObjectCardSummary> {
    const canonical = withoutRoutingHint(uri)
    if (this.failFor === canonical) throw new Error('the module failed')
    if (!(await this.access.can(actor, canonical, 'view')))
      return { object_uri: canonical, state: 'forbidden' }
    return {
      object_uri: canonical,
      state: 'ok',
      module: this.id,
      title: this.titles.get(canonical),
    }
  }

  checkAccess(actor: ActorContext, uri: string, action: PermissionLevel): Promise<boolean> {
    return this.access.can(actor, uri, action)
  }

  async objectTitle(uri: string): Promise<string | null> {
    return this.titles.get(withoutRoutingHint(uri)) ?? null
  }

  async onDomainEvent(event: DomainEventEnvelope): Promise<void> {
    if (this.failFor === event.object_uri) throw new Error('the module failed')
    this.told.push(event)
  }
}

export interface Harness {
  readonly kernel: Kernel
  readonly access: TestAccess
  readonly modules: Record<'doc' | 'work' | 'drive', TestModule>
  /** Every event the bus told, in the order it told them. */
  readonly events: DomainEventEnvelope[]
  /** What a listener or a module failed with. */
  readonly failures: ListenerFailure[]
  /** What was to follow a committed approval and failed. */
  readonly afterCommitErrors: unknown[]
  close(): Promise<void>
}

export interface HarnessOptions {
  /** What the Space allows an automated chain. */
  maxAgentHopDepth?: number
  limits?: Partial<LoopBreakerLimits>
  now?: () => Date
}

export async function openHarness(options: HarnessOptions = {}): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), 'platform-kernel-'))
  const store = await openSqliteStore({
    path: path.join(dir, 'kernel.db'),
    blobDir: path.join(dir, 'blobs'),
    now: options.now,
  })
  for (const account of [NICK, ADMIN, OTHER, AGENT, AGENT2, OUTSIDER])
    await store.repos.accounts.putAccount(account)
  await store.repos.spaceConfigs.put({
    space_id: SPACE,
    slug: null,
    host_domain: 'team-a.com',
    enabled_modules_json: '["im","doc","work","drive"]',
    max_agent_hop_depth: options.maxAgentHopDepth ?? 6,
    migrated_to_json: null,
    created_at: at,
    updated_at: at,
  })
  const spaces: SpaceReader = {
    space: (spaceId) => Promise.resolve(spaceId === SPACE ? SNAPSHOT : undefined),
  }
  const failures: ListenerFailure[] = []
  const afterCommitErrors: unknown[] = []
  const kernel = createKernel({
    db: store.db,
    repos: store.repos,
    spaces,
    now: options.now,
    limits: options.limits,
    onListenerError: (failure) => {
      failures.push(failure)
    },
    onEffectError: (error) => {
      afterCommitErrors.push(error)
    },
    onModuleError: (error) => {
      afterCommitErrors.push(error)
    },
    onAfterCommitError: (error) => {
      afterCommitErrors.push(error)
    },
  })
  const access = new TestAccess()
  const modules = {
    doc: new TestModule('doc', access),
    work: new TestModule('work', access),
    drive: new TestModule('drive', access),
  }
  for (const module of Object.values(modules)) kernel.modules.register(module)
  const events: DomainEventEnvelope[] = []
  kernel.events.on({ name: 'collector', listener: (event) => void events.push(event) })
  return {
    kernel,
    access,
    modules,
    events,
    failures,
    afterCommitErrors,
    close: async () => {
      await store.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}
