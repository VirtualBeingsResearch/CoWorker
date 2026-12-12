/**
 * A kernel on a real store with the four real modules mounted, for the tests
 * of work items, the drive, the chats and of what other systems report.
 *
 * The Space is the one the kernel's own harness has — an owner, an admin,
 * members, an outsider — and, as a Space has, two chats among its children.
 * Two members hold the Tag `tag_core`: a person and an agent, so that what is
 * decided for one can be compared with what is decided for the other. A test
 * changes the Space by changing the snapshot the harness holds.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { openSqliteStore } from '../../../platform-storage-sqlite/src/index.js'
import { deriveSealingKey } from '../../src/auth/keyRing.js'
import { createKernel, type DomainEventEnvelope, type Kernel } from '../../src/kernel/index.js'
import { mountModules, type MountOptions, type MountedModules } from '../../src/modules/index.js'
import { newGrantId } from '../../src/ids.js'
import type { ObjectGrant, PermissionLevel, SpaceSnapshot } from '../../src/permission/index.js'
import type { ImModuleOptions } from '../../src/im/index.js'
import type { ImMessage } from '../../src/im/index.js'
import { WebhookService } from '../../src/work/index.js'
import {
  ADMIN,
  AGENT,
  AGENT2,
  NODE,
  NICK,
  OTHER,
  OUTSIDER,
  SPACE,
  actor,
} from '../kernel/harness.js'

const at = '2026-12-12T09:00:00.000Z'
const SEALING = deriveSealingKey('platform-modules-test-sealing-secret-0123456789abcdef')

export { ADMIN, AGENT, AGENT2, NICK, NODE, OTHER, OUTSIDER, SPACE, actor }

/** The two chats of the Space: one every member sees, one kept for `tag_core`. */
export const GENERAL = 'obj:im:team:room_general'
export const CORE_ROOM = 'obj:im:team:room_core'

/** The Space as the tests start with it. */
export const firstSpace = (): SpaceSnapshot => ({
  space_id: SPACE,
  name: 'Core Engineering Space',
  host_node_id: NODE,
  room_state_version: 1,
  deleted: false,
  owner_member_id: `${NICK.account_id}@${NODE}`,
  members_visible: true,
  tags: [
    { tag_id: 'tag_core', name: '#核心研发' },
    { tag_id: 'tag_docs', name: '#文档' },
  ],
  members: (
    [
      { account: NICK, role: 'owner', tag_ids: [] },
      { account: ADMIN, role: 'admin', tag_ids: [] },
      { account: OTHER, role: 'member', tag_ids: ['tag_core'] },
      { account: AGENT, role: 'member', tag_ids: ['tag_core'] },
      { account: AGENT2, role: 'member', tag_ids: [] },
    ] as const
  ).map(({ account: who, role, tag_ids }) => ({
    member_id: `${who.account_id}@${NODE}`,
    actor: who.account_id,
    node_id: NODE,
    role,
    tag_ids: [...tag_ids],
  })),
  children: [
    {
      room_id: 'room_general',
      host_node_id: NODE,
      name: 'general',
      kind: 'group',
      access_tags: [],
      tag_match_mode: 'any',
    },
    {
      room_id: 'room_core',
      host_node_id: NODE,
      name: 'core',
      kind: 'channel',
      access_tags: ['tag_core'],
      tag_match_mode: 'any',
    },
  ],
})

export interface ModulesHarness {
  kernel: Kernel
  modules: MountedModules
  webhooks: WebhookService
  /** The Space as the permission model reads it. A test changes it in place. */
  space: SpaceSnapshot
  /** What was said in each chat, as the host that keeps it holds it. A test writes to it. */
  chat: Map<string, ImMessage[]>
  /** Every event the bus told, in the order it told them. */
  events: DomainEventEnvelope[]
  /** What failed in a listener, in an effect or in a module. */
  failures: unknown[]
  told(eventType: string): DomainEventEnvelope[]
  /** Gives an account, or whoever holds a Tag, a capability on one object. */
  grant(
    objectUri: string,
    to: { account: string } | { tag: string },
    permission: PermissionLevel,
    mode?: ObjectGrant['override_mode'],
  ): Promise<void>
  close(): Promise<void>
}

export interface ModulesHarnessOptions extends MountOptions {
  now?: () => Date
  /** `false` for a host that keeps no plain words of its chats. */
  chatHistory?: boolean
}

export async function openModules(options: ModulesHarnessOptions = {}): Promise<ModulesHarness> {
  const dir = await mkdtemp(path.join(tmpdir(), 'platform-modules-'))
  const store = await openSqliteStore({
    path: path.join(dir, 'modules.db'),
    blobDir: path.join(dir, 'blobs'),
    now: options.now,
  })
  for (const account of [NICK, ADMIN, OTHER, AGENT, AGENT2, OUTSIDER])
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
  const space = firstSpace()
  const chat = new Map<string, ImMessage[]>()
  const failures: unknown[] = []
  const events: DomainEventEnvelope[] = []
  const kernel = createKernel({
    db: store.db,
    repos: store.repos,
    spaces: { space: (spaceId) => Promise.resolve(spaceId === SPACE ? space : undefined) },
    now: options.now,
    onListenerError: (failure) => void failures.push(failure),
    onEffectError: (error) => void failures.push(error),
    onModuleError: (error) => void failures.push(error),
  })
  kernel.events.on({ name: 'collector', listener: (event) => void events.push(event) })
  // The host keeps the history of a chat, and tells it as it is kept.
  const history: NonNullable<ImModuleOptions['history']> = async (
    _spaceId,
    roomId,
    { since_seq, limit },
  ) => {
    const all = chat.get(roomId) ?? []
    const after = since_seq === null ? all : all.filter(({ seq }) => seq > since_seq)
    return { messages: structuredClone(after.slice(0, limit)), latest_seq: all.at(-1)?.seq ?? null }
  }
  const modules = mountModules(kernel, {
    ...options,
    docs: { onError: (error) => void failures.push(error), ...options.docs },
    im: options.chatHistory === false ? { ...options.im } : { ...options.im, history },
  })
  const webhooks = new WebhookService(kernel, modules.work.items, {
    sealingKey: SEALING,
    runs: kernel.runs,
    now: options.now,
  })
  return {
    kernel,
    modules,
    webhooks,
    space,
    chat,
    events,
    failures,
    told: (eventType) => events.filter((event) => event.event_type === eventType),
    grant: async (objectUri, to, permission, mode = 'grant') => {
      await store.repos.grants.put({
        grant_id: newGrantId(),
        space_id: SPACE,
        object_uri: objectUri,
        principal_type: 'account' in to ? 'account' : 'tag',
        principal_id: 'account' in to ? to.account : to.tag,
        override_mode: mode,
        permission,
        expires_at: null,
        created_by: NICK.account_id,
        created_at: at,
      })
    },
    close: async () => {
      await modules.close()
      await store.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}
