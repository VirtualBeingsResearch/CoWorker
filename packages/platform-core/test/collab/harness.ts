/**
 * A kernel on a real store with the real `doc` module mounted, for the tests
 * of documents.
 *
 * The Space is the one the kernel's own harness has — an owner, an admin,
 * members, an outsider — with a collection in it whose rule is what most of
 * the tests turn on: a member may suggest by default, and holds more or less
 * by Tag.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { openSqliteStore } from '../../../platform-storage-sqlite/src/index.js'
import { actor, ADMIN, AGENT, NODE, NICK, OTHER, OUTSIDER, SPACE } from '../kernel/harness.js'
import { actorOf, type AccountRecord, type ActorContext } from '../../src/account.js'
import { DocModule } from '../../src/collab/module.js'
import type { DocService, DocServiceOptions } from '../../src/collab/service.js'
import { createKernel, type DomainEventEnvelope, type Kernel } from '../../src/kernel/index.js'
import type { SpaceSnapshot } from '../../src/permission/index.js'
import type { DocCollection } from '../../src/storage/documents.js'

const at = '2026-12-12T09:00:00.000Z'

const READER: AccountRecord = {
  ...OTHER,
  account_id: 'acc_01HZX0READ0000000000000',
  handle: 'reader',
  display_name: 'reader',
}

export const collection: DocCollection = {
  collection_id: 'col_01HZX0DOCS0000000000000',
  space_id: SPACE,
  name: '文档',
  icon: null,
  access_tags: [],
  tag_match_mode: 'any',
  // A member may suggest; editing and reading are by Tag, and approving by role.
  default_member_permission: 'suggest',
  tag_permissions: { tag_editor: 'edit', tag_reader: 'view' },
  sort_order: 0,
  created_by: NICK.account_id,
  created_at: at,
}

/** The Space as the tests start with it. A test changes it by changing the snapshot the harness holds. */
const firstSnapshot = (): SpaceSnapshot => ({
  space_id: SPACE,
  name: 'Core Engineering Space',
  host_node_id: NODE,
  room_state_version: 1,
  deleted: false,
  owner_member_id: `${NICK.account_id}@${NODE}`,
  members_visible: true,
  tags: [
    { tag_id: 'tag_editor', name: '#可编辑' },
    { tag_id: 'tag_reader', name: '#只读' },
  ],
  members: [
    { account: NICK, role: 'owner', tag_ids: [] },
    { account: ADMIN, role: 'admin', tag_ids: [] },
    { account: OTHER, role: 'member', tag_ids: [] },
    { account: AGENT, role: 'member', tag_ids: ['tag_editor'] },
    { account: READER, role: 'member', tag_ids: ['tag_reader'] },
  ].map(({ account: who, role, tag_ids }) => ({
    member_id: `${who.account_id}@${NODE}`,
    actor: who.account_id,
    node_id: NODE,
    role,
    tag_ids,
  })) as SpaceSnapshot['members'],
  children: [],
})

export const READER_ACTOR: ActorContext = actorOf(READER)

export interface CollabHarness {
  kernel: Kernel
  module: DocModule
  docs: DocService
  /** The Space as the permission model reads it. A test changes it in place. */
  space: SpaceSnapshot
  collection: DocCollection
  /** Every event the bus told, in the order it told them. */
  events: DomainEventEnvelope[]
  /** What failed in a listener, in an effect, in a module or in the documents. */
  failures: unknown[]
  /** Each change said to be kept, with the version the database had the document at that moment. */
  kept: Array<{ docId: string; version: number; inDatabase: number | undefined }>
  /** Waits until every version looked up for `kept` was read. */
  drain(): Promise<void>
  told(eventType: string): DomainEventEnvelope[]
  /** Closes the documents and mounts the module again on the same store, the way a host that stopped and started again does. */
  restart(): Promise<void>
  close(): Promise<void>
}

export async function openCollab(options: DocServiceOptions = {}): Promise<CollabHarness> {
  const dir = await mkdtemp(path.join(tmpdir(), 'platform-collab-'))
  const store = await openSqliteStore({
    path: path.join(dir, 'collab.db'),
    blobDir: path.join(dir, 'blobs'),
  })
  for (const account of [NICK, ADMIN, OTHER, AGENT, OUTSIDER, READER])
    await store.repos.accounts.putAccount(account)
  // The platform's own light row for the Space. Everything else about it is `im-proto`'s.
  await store.repos.spaceConfigs.put({
    space_id: SPACE,
    slug: null,
    host_domain: 'team-a.com',
    enabled_modules_json: '["im","doc","work","drive"]',
    max_agent_hop_depth: 6,
    migrated_to_json: null,
    created_at: at,
    updated_at: at,
  })
  await store.repos.docs.putCollection(collection)
  const space = firstSnapshot()
  const failures: unknown[] = []
  const events: DomainEventEnvelope[] = []
  const kept: Array<{ docId: string; version: number; inDatabase: number | undefined }> = []
  let looking = 0
  let kernel: Kernel
  let module: DocModule

  const mount = async (): Promise<void> => {
    kernel = createKernel({
      db: store.db,
      repos: store.repos,
      spaces: { space: (spaceId) => Promise.resolve(spaceId === SPACE ? space : undefined) },
      onListenerError: (failure) => void failures.push(failure),
      onEffectError: (error) => void failures.push(error),
      onModuleError: (error) => void failures.push(error),
    })
    kernel.events.on({ name: 'collector', listener: (event) => void events.push(event) })
    module = new DocModule(kernel, {
      onError: (error) => void failures.push(error),
      ...options,
    })
    module.docs.live = {
      // Said once the change is kept, and never before. The database is asked what it has right then.
      onKept: (docId, _update, version) => {
        looking += 1
        void store.repos.docs
          .getDocument(docId)
          .then((record) => kept.push({ docId, version, inDatabase: record?.version }))
          .finally(() => void (looking -= 1))
      },
    }
    kernel.modules.register(module)
    kernel.actions.register(module.acceptSuggestion)
  }
  await mount()

  return {
    get kernel() {
      return kernel
    },
    get module() {
      return module
    },
    get docs() {
      return module.docs
    },
    space,
    collection,
    events,
    failures,
    kept,
    told: (eventType: string) => events.filter((event) => event.event_type === eventType),
    drain: async () => {
      while (looking) await new Promise((resolve) => setTimeout(resolve, 5))
    },
    restart: async () => {
      await module.docs.close()
      await mount()
    },
    close: async () => {
      await module.docs.close()
      await store.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

export { ADMIN, AGENT, NICK, OTHER, OUTSIDER, READER, SPACE, actor }
