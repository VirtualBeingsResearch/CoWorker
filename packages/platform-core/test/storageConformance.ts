/**
 * The storage conformance suite. It is not a test file of its own: the
 * SQLite store and the PostgreSQL store each run it against a real database,
 * and both have to pass every case the same way.
 *
 * What it holds the two to is what the kernel depends on: the schema the
 * kernel names, the same migrations number for number, `im-proto`'s Spaces
 * read back as they were written, the constraints that stand behind the
 * service's own checks, blobs by their hash, and a transaction that keeps
 * what it wrote or nothing.
 */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { AccountDeviceRecord, AccountIdentityRecord, AccountRecord } from '../src/account.js'
import type { OauthProviderRecord } from '../src/auth/oauth-client.js'
import { isPlatformError } from '../src/errors.js'
import type { ObjectGrant } from '../src/permission/index.js'
import {
  platformTables,
  DEFAULT_WORKFLOW,
  type AuditEntry,
  type CommentRecord,
  type DocCollection,
  type DocSuggestion,
  type DocUpdateRow,
  type DocumentRecord,
  type DriveNodeRecord,
  type DriveNodeVersion,
  type ExternalLinkRecord,
  type InboxItem,
  type Migration,
  type ObjectLink,
  type PlatformStore,
  type ProjectCycle,
  type ProjectRecord,
  type Proposal,
  type SavedViewRecord,
  type SearchTerms,
  type SpacePlatformConfig,
  type Thread,
  type ThreadAnchor,
  type WebhookDelivery,
  type WebhookEndpoint,
  type WorkItemRecord,
  type WorkItemStore,
  type WorkRun,
  type WorkRunStep,
} from '../src/storage/index.js'
import { searchTokens, tokenize } from '../src/tokenizer.js'
import { compareRanks, rankBetween, spreadRanks } from '../src/work/rank.js'

export interface ConformanceTarget {
  readonly dialect: 'sqlite' | 'postgres'
  /**
   * Opens a database nothing else has written to. Opening the same `name`
   * again with `reuse` continues the database an earlier call left behind.
   */
  open(name: string, options?: { reuse?: boolean }): Promise<PlatformStore>
  /** The columns a table has, in the order the database lists them. */
  columns(store: PlatformStore, table: string): Promise<string[]>
  /** What the other store brings, so the two can be held to the same migrations. */
  readonly counterpart: readonly Migration[]
  /**
   * Columns only this database has, by table: the one PostgreSQL generates to
   * keep a full-text index in. They are expected beside the kernel's own.
   */
  readonly ownColumns?: Readonly<Record<string, readonly string[]>>
  /** Why the database could not be reached. The suite is then skipped, and says so. */
  readonly unavailable?: string
}

/** How many rows a table has, as a number on either database. */
const COUNT = (table: string) => `SELECT CAST(COUNT(*) AS INTEGER) AS n FROM ${table}`

/** Puts strings in the order of their bytes, which is the order an identifier has. */
const byBytes = (left: string, right: string) =>
  Buffer.compare(Buffer.from(left), Buffer.from(right))

/** A Space record in the shape `im-proto` keeps one, with a little of every kind of value. */
const SPACE_RECORD = {
  room_id: 'team',
  kind: 'space',
  room_state_version: 7,
  name: '核心研发 Space',
  members_visible: true,
  quota: { max_bytes: 1048576, note: null },
  tags: [
    { tag_id: 'tag_core', name: '#核心研发' },
    { tag_id: 'tag_fe', name: '#前端' },
  ],
  members: [
    {
      member_id: 'acc_01HZX0OWNER000000000000@im_9xK2mPqR7vLw',
      role: 'owner',
      tag_ids: ['tag_core'],
    },
    {
      member_id: 'acc_01HZX0MEMBER00000000000@im_AAAAAAAAAAAA',
      role: 'member',
      tag_ids: ['tag_fe'],
    },
  ],
  children: [],
}

const at = (minute: number) => new Date(Date.UTC(2026, 11, 12, 9, minute, 0, 123)).toISOString()

/** An account whose id ends in `SUFFIX` and whose handle is `suffix`. */
const account = (suffix: string, extra: Partial<AccountRecord> = {}): AccountRecord => ({
  account_id: `acc_01HZX0${suffix}000000000000`,
  handle: suffix.toLowerCase(),
  home_domain: 'team-a.com',
  home_platform_node_id: 'im_9xK2mPqR7vLw',
  kind: 'human',
  display_name: `Nick ${suffix}`,
  avatar_url: null,
  status: 'active',
  host_role: 'member',
  merged_into_id: null,
  created_at: at(1),
  updated_at: at(1),
  ...extra,
})
const NICK = account('NICK').account_id

const identity = (
  suffix: string,
  extra: Partial<AccountIdentityRecord> = {},
): AccountIdentityRecord => ({
  identity_id: `idn_01HZX0${suffix}000000000000`,
  account_id: NICK,
  issuer: 'https://idp.team-a.com',
  subject: `auth0|${suffix}`,
  credential_hash: null,
  verified_email: 'nick@team-a.com',
  email_verified: true,
  created_at: at(2),
  ...extra,
})

const device = (suffix: string, extra: Partial<AccountDeviceRecord> = {}): AccountDeviceRecord => ({
  device_id: `dev_01HZX0${suffix}000000000000`,
  account_id: NICK,
  im_node_id: 'im_AAAAAAAAAAAA',
  device_name: `Nick’s ${suffix}`,
  device_kind: 'dsh_desktop',
  ed25519_pub: 'ZXIyNTUxOXB1YmxpYy1rZXktMDAx',
  x25519_pub: 'eDI1NTE5OXB1YmxpYy1rZXktMDAx',
  enc_key_epoch: 1,
  enc_key_binding: 'v1.0',
  capabilities_json: '{"host":true,"relay":false}',
  revoked_at: null,
  last_seen_at: null,
  created_at: at(3),
  ...extra,
})

const config = (
  spaceId: string,
  extra: Partial<SpacePlatformConfig> = {},
): SpacePlatformConfig => ({
  space_id: spaceId,
  slug: null,
  host_domain: 'team-a.com',
  enabled_modules_json: '["im","doc","work","drive"]',
  max_agent_hop_depth: 6,
  migrated_to_json: null,
  created_at: at(4),
  updated_at: at(4),
  ...extra,
})

const grant = (suffix: string, spaceId: string, extra: Partial<ObjectGrant> = {}): ObjectGrant => ({
  grant_id: `grt_01HZX0${suffix}000000000000`,
  space_id: spaceId,
  object_uri: `obj:doc:${spaceId}:doc_01HZX0DOC0000000000000`,
  principal_type: 'account',
  principal_id: 'acc_01HZX0GUEST0000000000000',
  override_mode: 'grant',
  permission: 'view',
  expires_at: null,
  created_by: NICK,
  created_at: at(5),
  ...extra,
})

const provider = (slug: string, enabled = true): OauthProviderRecord => ({
  provider_id: `prv_${slug}`,
  slug,
  display_name: `Login with ${slug}`,
  kind: 'oidc',
  issuer_url: `https://${slug}.example.test`,
  client_id: `client-${slug}`,
  client_secret_enc: 'v1.AQID.AAAA.AAAA',
  scopes: 'openid profile email',
  enabled,
  created_at: at(6),
  updated_at: at(6),
})

/** Content with a little of every script in it, long enough to be more than a pointer. */
const CONTENT = new TextEncoder().encode('搭档协作空间 — human and agent alike.\n'.repeat(3000))
const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')

/** An id with the platform's prefix and a readable 26-character ULID part. */
const id = (prefix: string, suffix: string) =>
  `${prefix}_01HZX0${suffix}${'0'.repeat(20 - suffix.length)}`

const ITEM_URI = 'obj:work:team:wrk_01HZX0ITEM00000000000'
const DOC_ID = id('doc', 'DOC')
const DOC_URI = `obj:doc:team:${DOC_ID}`
const AGENT = account('AGENT', { kind: 'agent', handle: 'coworker-01' }).account_id
const OTHER = account('OTHER')

const document = (extra: Partial<DocumentRecord> = {}): DocumentRecord => ({
  doc_id: DOC_ID,
  space_id: 'team',
  collection_id: null,
  parent_doc_id: null,
  kind: 'page',
  title: 'im-proto 网络规范',
  version: 0,
  schema_version: 1,
  plain_text_cache: '',
  search_tokens: '',
  sort_order: 0,
  created_by: NICK,
  updated_by: NICK,
  archived_at: null,
  created_at: at(7),
  updated_at: at(7),
  ...extra,
})

/** An update of the document, with whatever bytes it carries. */
const update = (
  seq: number,
  payload: Uint8Array,
  extra: Partial<DocUpdateRow> = {},
): DocUpdateRow => ({
  doc_id: DOC_ID,
  seq,
  is_snapshot: false,
  is_milestone: false,
  payload,
  created_at: at(8),
  ...extra,
})

/** The index row of a revision suggestion; its text is in the document itself. */
const suggestion = (suffix: string, extra: Partial<DocSuggestion> = {}): DocSuggestion => ({
  suggestion_id: id('sug', suffix),
  doc_id: DOC_ID,
  space_id: 'team',
  author_id: NICK,
  linked_uri: ITEM_URI,
  proposal_id: null,
  summary: '改为指数退避',
  status: 'open',
  decided_by: null,
  decided_at: null,
  created_at: at(9),
  ...extra,
})

const link = (suffix: string, extra: Partial<ObjectLink> = {}): ObjectLink => ({
  link_id: id('lnk', suffix),
  space_id: 'team',
  source_uri: ITEM_URI,
  target_uri: DOC_URI,
  relation_type: 'mentions',
  context_snippet: '见 im-proto 网络规范',
  created_by: NICK,
  created_at: at(9),
  ...extra,
})

const notice = (suffix: string, extra: Partial<InboxItem> = {}): InboxItem => ({
  inbox_id: id('inb', suffix),
  recipient_id: NICK,
  space_id: 'team',
  source_domain: 'doc',
  category: 'assign_mention',
  event_type: 'doc.suggestion.created',
  object_uri: DOC_URI,
  dedup_key: `doc.suggestion.created:${suffix}`,
  title: 'Alex 对「im-proto 网络规范」提交了修订建议',
  summary: '改为指数退避',
  actor_id: null,
  payload: { suggestion_id: id('sug', suffix) },
  read_at: null,
  archived_at: null,
  created_at: at(10),
  ...extra,
})

const ANCHOR: ThreadAnchor = {
  block_id: 'blk_0001',
  quote_text: '断线重连间隔固定为 5 秒',
  yjs_rel_start_b64: 'AAECAwQ=',
  yjs_rel_end_b64: 'AAECAwU=',
}
const thread = (suffix: string, extra: Partial<Thread> = {}): Thread => ({
  thread_id: id('thr', suffix),
  space_id: 'team',
  object_uri: DOC_URI,
  anchor: ANCHOR,
  status: 'open',
  resolved_by: null,
  resolved_at: null,
  created_by: NICK,
  created_at: at(11),
  ...extra,
})
const comment = (suffix: string, extra: Partial<CommentRecord> = {}): CommentRecord => ({
  comment_id: id('cmt', suffix),
  thread_id: id('thr', 'FIRST'),
  space_id: 'team',
  author_id: NICK,
  body_md: '请看 `CORE-108`：这里建议改为指数退避。',
  mentions: [ITEM_URI, 'CORE-108'],
  reactions: { '👍': [NICK], '✅': [] },
  edited_at: null,
  deleted_at: null,
  created_at: at(14),
  ...extra,
})

const proposal = (suffix: string, extra: Partial<Proposal> = {}): Proposal => ({
  proposal_id: id('prop', suffix),
  space_id: 'team',
  title: '关闭 CORE-108',
  summary: '采纳修订建议后关闭',
  proposer_id: NICK,
  primary_uri: ITEM_URI,
  actions: [
    { type: 'work.transition', item_uri: ITEM_URI, status: 'done' },
    { type: 'doc.accept_suggestion', suggestion_id: id('sug', 'FIRST'), expected_version: 3 },
  ],
  reviewer_ids: [account('OTHER').account_id],
  status: 'pending',
  decided_by: null,
  decision_note: null,
  decided_at: null,
  created_at: at(11),
  updated_at: at(11),
  ...extra,
})

const run = (suffix: string, extra: Partial<WorkRun> = {}): WorkRun => ({
  run_id: id('run', suffix),
  space_id: 'team',
  target_uri: ITEM_URI,
  actor_id: AGENT,
  title: '定位断链根因',
  status: 'in_progress',
  phase_label: '定位根因',
  summary: '',
  external_session_ref: 'sess_01',
  artifacts: [{ uri: DOC_URI }],
  started_at: at(11),
  finished_at: null,
  updated_at: at(11),
  ...extra,
})
const step = (
  suffix: string,
  runId: string,
  seq: number,
  extra: Partial<WorkRunStep> = {},
): WorkRunStep => ({
  step_id: id('stp', suffix),
  run_id: runId,
  seq,
  label: '复现问题',
  status: 'completed',
  detail: '3 次中有 1 次失败',
  actor_id: AGENT,
  timestamp: at(12),
  ...extra,
})

const audit = (suffix: string, extra: Partial<AuditEntry> = {}): AuditEntry => ({
  audit_id: id('aud', suffix),
  space_id: 'team',
  actor_id: NICK,
  actor_kind: 'human',
  action: 'doc.patch_blocks',
  target_uri: DOC_URI,
  before_summary: '间隔固定为 5 秒',
  after_summary: '指数退避',
  proposal_id: null,
  created_at: at(11),
  ...extra,
})

const PROJECT_ID = id('prj', 'CORE')

/** A record with a value of a kind its type rules out, to ask whether the database rules it out too. */
const unchecked = <T>(value: unknown): T => value as T

const project = (suffix: string, extra: Partial<ProjectRecord> = {}): ProjectRecord => ({
  project_id: id('prj', suffix),
  space_id: 'team',
  project_key: suffix,
  name: `Project ${suffix}`,
  description: '',
  access_tags: [],
  tag_match_mode: 'any',
  default_member_permission: 'edit',
  tag_permissions: {},
  next_item_seq: 1,
  workflow: DEFAULT_WORKFLOW,
  custom_schema: [],
  created_by: NICK,
  created_at: at(15),
  updated_at: at(15),
  ...extra,
})

const cycle = (suffix: string, extra: Partial<ProjectCycle> = {}): ProjectCycle => ({
  cycle_id: id('cyc', suffix),
  project_id: PROJECT_ID,
  name: `Sprint ${suffix}`,
  kind: 'cycle',
  status: 'active',
  starts_at: at(16),
  ends_at: at(17),
  created_at: at(16),
  ...extra,
})

/** An item of `CORE` whose number is the next one. The suffix says which document is its body. */
const item = (
  suffix: string,
  number: number,
  extra: Partial<WorkItemRecord> = {},
): WorkItemRecord => ({
  item_id: id('wrk', suffix),
  space_id: 'team',
  project_id: PROJECT_ID,
  item_key: `CORE-${number}`,
  type: 'task',
  title: `Item ${number}`,
  description_doc_id: id('doc', `BODY${suffix}`),
  status: 'todo',
  status_category: 'todo',
  priority: 'p2',
  reporter_id: NICK,
  assignee_ids: [AGENT],
  cycle_id: null,
  parent_item_id: null,
  tag_ids: [],
  custom_fields: {},
  search_tokens: searchTokens(`Item ${number} CORE-${number}`),
  sort_rank: 'V',
  due_at: null,
  archived_at: null,
  version: 1,
  created_at: at(18),
  updated_at: at(18),
  ...extra,
})

const view = (suffix: string, extra: Partial<SavedViewRecord> = {}): SavedViewRecord => ({
  view_id: id('vw', suffix),
  space_id: 'team',
  project_id: PROJECT_ID,
  name: `View ${suffix}`,
  layout: 'kanban',
  filter: { status: ['todo'] },
  group_by: 'assignee',
  sort: [{ field: 'priority', direction: 'asc' }],
  visibility: 'space',
  created_by: NICK,
  created_at: at(19),
  ...extra,
})

const node = (suffix: string, extra: Partial<DriveNodeRecord> = {}): DriveNodeRecord => ({
  node_id: id('drv', suffix),
  space_id: 'team',
  parent_id: null,
  kind: 'file',
  name: `${suffix}.md`,
  mime_type: 'text/markdown',
  size_bytes: 12,
  latest_sha256: digest(CONTENT.subarray(0, 12)),
  version: 1,
  access_tags: [],
  tag_match_mode: 'any',
  default_member_permission: 'edit',
  tag_permissions: {},
  search_tokens: searchTokens(`${suffix}.md`),
  created_by: NICK,
  updated_by: NICK,
  created_at: at(20),
  updated_at: at(20),
  ...extra,
})

const nodeVersion = (file: DriveNodeRecord, version: number): DriveNodeVersion => ({
  node_id: file.node_id,
  version,
  sha256: file.latest_sha256!,
  size_bytes: file.size_bytes,
  mime_type: file.mime_type,
  uploaded_by: NICK,
  created_at: at(20),
})

const extLink = (suffix: string, extra: Partial<ExternalLinkRecord> = {}): ExternalLinkRecord => ({
  ext_link_id: id('ext', suffix),
  space_id: 'team',
  object_uri: ITEM_URI,
  provider: 'github',
  kind: 'pr',
  external_ref: '412',
  title: 'Fix: reconnect with backoff',
  url: 'https://github.com/acme/core/pull/412',
  status: 'open',
  meta: { sha: 'ab12' },
  created_at: at(21),
  updated_at: at(21),
  ...extra,
})

const endpoint = (provider: WebhookEndpoint['provider']): WebhookEndpoint => ({
  endpoint_id: id('whk', provider.toUpperCase()),
  space_id: 'team',
  provider,
  secret_sealed: 'v1.AQID.AAAA.AAAA',
  created_by: NICK,
  created_at: at(22),
})

const delivery = (
  provider: WebhookDelivery['provider'],
  deliveryId: string,
  extra: Partial<WebhookDelivery> = {},
): WebhookDelivery => ({
  space_id: 'team',
  provider,
  delivery_id: deliveryId,
  received_at: at(23),
  result: 'linked',
  ...extra,
})

export function describePlatformStore(target: ConformanceTarget): void {
  const suite = target.unavailable ? describe.skip : describe

  /** Opens a database for one case, and closes it when the case has run. */
  const withStore = async (
    name: string,
    run: (store: PlatformStore) => Promise<void>,
    options: { reuse?: boolean } = {},
  ) => {
    const store = await target.open(name, options)
    try {
      await run(store)
    } finally {
      await store.close()
    }
  }

  /** What a call threw: the platform's own code and details for it, `passed`, or `driver error`. */
  const outcome = async (run: () => Promise<unknown>): Promise<string> => {
    try {
      await run()
      return 'passed'
    } catch (thrown) {
      if (!isPlatformError(thrown)) return 'driver error'
      return thrown.details ? `${thrown.code} ${JSON.stringify(thrown.details)}` : thrown.code
    }
  }

  suite(
    `storage conformance (${target.dialect})${target.unavailable ? `: ${target.unavailable}` : ''}`,
    () => {
      describe('the schema', () => {
        it('has every table the kernel names, with exactly its columns', async () => {
          await withStore('schema', async (store) => {
            for (const described of platformTables()) {
              const listed = await target.columns(store, described.name)
              const own = target.ownColumns?.[described.name] ?? []
              expect(listed.filter((name) => !own.includes(name)).sort(), described.name).toEqual(
                described.columns.map(({ name }) => name).sort(),
              )
              // A column the database is said to keep has to be there as well.
              expect(
                own.filter((name) => !listed.includes(name)),
                described.name,
              ).toEqual([])
            }
            // Both are created outside the kernel's table list and are held to a fixed shape.
            expect([...(await target.columns(store, 'im_proto_kv'))].sort()).toEqual([
              'expires_at',
              'key',
              'value',
            ])
            expect([...(await target.columns(store, 'platform_migrations'))].sort()).toEqual([
              'applied_at',
              'id',
              'name',
            ])
          })
        })

        it('brings the migrations the other store brings, number for number', async () => {
          await withStore('migrations-listed', async (store) => {
            expect(store.migrations.map(({ id, name }) => ({ id, name }))).toEqual(
              target.counterpart.map(({ id, name }) => ({ id, name })),
            )
          })
        })

        it('applies each migration once, and remembers it when the database is opened again', async () => {
          await withStore('migrations-applied', async (first) => {
            expect(await first.appliedMigrations()).toEqual(
              first.migrations.map(({ id, name }) => ({
                id,
                name,
                applied_at: expect.any(String),
              })),
            )
            await first.kv.set('rooms:v1:host:team', SPACE_RECORD)
          })
          await withStore(
            'migrations-applied',
            async (again) => {
              expect((await again.appliedMigrations()).map(({ id }) => id)).toEqual(
                again.migrations.map(({ id }) => id),
              )
              expect(await again.kv.get('rooms:v1:host:team')).toEqual(SPACE_RECORD)
            },
            { reuse: true },
          )
        })
      })

      describe('im-proto’s store for Spaces', () => {
        it('gives a Space record back exactly as it was written', async () => {
          await withStore('kv-round-trip', async (store) => {
            await store.kv.set('rooms:v1:host:team', SPACE_RECORD)
            expect(await store.kv.get('rooms:v1:host:team')).toEqual(SPACE_RECORD)
            await store.kv.set('rooms:v1:host:team', { ...SPACE_RECORD, room_state_version: 8 })
            expect(
              await store.kv.get<{ room_state_version: number }>('rooms:v1:host:team'),
            ).toMatchObject({ room_state_version: 8 })
          })
        })

        it('lists the entries under a prefix in key order, and nothing beside them', async () => {
          await withStore('kv-entries', async (store) => {
            const keys = [
              'rooms:v1:host:team',
              'rooms:v1:host:team-child',
              'rooms:v1:host:zap',
              'rooms:v1:invite:team',
              'other:v1:host:team',
            ]
            for (const [n, key] of keys.entries()) await store.kv.set(key, { n })
            expect((await store.kv.entries('rooms:v1:host:')).map(({ key }) => key)).toEqual(
              keys.filter((key) => key.startsWith('rooms:v1:host:')).sort(byBytes),
            )
            await store.kv.clear('rooms:v1:host:team')
            expect((await store.kv.entries()).map(({ key }) => key)).toEqual(
              keys.filter((key) => !key.startsWith('rooms:v1:host:team')).sort(byBytes),
            )
          })
        })

        it('forgets an entry at its expiry, and one set with an expiry already past', async () => {
          await withStore('kv-expiry', async (store) => {
            const now = Date.now()
            await store.kv.set('gone', 1, now - 1)
            await store.kv.set('soon', 2, now + 60_000)
            await store.kv.set('forever', 3)
            expect(await store.kv.get('gone')).toBeUndefined()
            expect(await store.kv.get('soon')).toBe(2)
            expect(
              (await store.kv.entries()).map(({ key, expiresAt }) => ({ key, expiresAt })),
            ).toEqual([
              { key: 'forever', expiresAt: undefined },
              { key: 'soon', expiresAt: now + 60_000 },
            ])
            await store.kv.set('soon', 2, now - 1)
            expect(await store.kv.get('soon')).toBeUndefined()
            expect(await store.kv.delete('forever')).toBe(true)
            expect(await store.kv.delete('forever')).toBe(false)
          })
        })

        it('refuses what it cannot store instead of keeping something else', async () => {
          await withStore('kv-refusals', async (store) => {
            expect(await outcome(() => store.kv.set('', 1))).toBe('driver error')
            expect(await outcome(() => store.kv.set('x', undefined))).toBe('driver error')
            expect(await outcome(() => store.kv.set('x', 1, Number.NaN))).toBe('driver error')
            expect(await store.kv.get('x')).toBeUndefined()
          })
        })
      })

      describe('accounts', () => {
        it('keeps an account, its identities and its devices as they were written', async () => {
          await withStore('accounts', async ({ repos }) => {
            const nick = account('NICK', { avatar_url: 'https://cdn.example.test/nick.png' })
            await repos.accounts.putAccount(nick)
            await repos.accounts.putAccount(account('ADMIN'))
            await repos.accounts.putAccount(
              account('AGENT', { kind: 'agent', handle: 'coworker-01' }),
            )
            expect(await repos.accounts.getAccount(nick.account_id)).toEqual(nick)
            expect(
              await repos.accounts.findAccountByHandle('coworker-01', 'team-a.com'),
            ).toMatchObject({ kind: 'agent', account_id: account('AGENT').account_id })

            const verified = identity('GH')
            const unverified = identity('GL', { email_verified: false })
            await repos.accounts.putIdentity(verified)
            await repos.accounts.putIdentity(unverified)
            expect(await repos.accounts.findIdentity('https://idp.team-a.com', 'auth0|GH')).toEqual(
              verified,
            )
            expect(await repos.accounts.listIdentities(NICK)).toEqual([verified, unverified])
            // Another account's identity with the same email comes back too: what is
            // done about an unverified match is the service's decision, not the store's.
            const elsewhere = identity('AD', { account_id: account('ADMIN').account_id })
            await repos.accounts.putIdentity(elsewhere)
            expect(
              (await repos.accounts.findIdentitiesByEmail('nick@team-a.com')).map(
                ({ identity_id }) => identity_id,
              ),
            ).toEqual(
              [elsewhere, verified, unverified].map(({ identity_id }) => identity_id).sort(byBytes),
            )
            expect(await repos.accounts.findIdentitiesByEmail('Nick@team-a.com')).toEqual([])

            const laptop = device('LAPTOP', { last_seen_at: at(9) })
            const phone = device('PHONE', { im_node_id: 'im_BBBBBBBBBBBB' })
            await repos.accounts.putDevice(laptop)
            await repos.accounts.putDevice(phone)
            expect(await repos.accounts.getDevice(laptop.device_id)).toEqual(laptop)
            expect(await repos.accounts.findDeviceByNode(NICK, 'im_AAAAAAAAAAAA')).toEqual(laptop)
            expect(
              (await repos.accounts.listDevices(NICK)).map(({ device_id }) => device_id),
            ).toEqual([laptop, phone].map(({ device_id }) => device_id).sort(byBytes))
            // One physical node carries several accounts.
            const admin = device('ADMIN', { account_id: account('ADMIN').account_id })
            await repos.accounts.putDevice(admin)
            expect(
              await repos.accounts.findDeviceByNode(account('ADMIN').account_id, 'im_AAAAAAAAAAAA'),
            ).toEqual(admin)
            expect(await repos.accounts.findDeviceByNode(NICK, 'im_BBBBBBBBBBBB')).toEqual(phone)
          })
        })

        it('answers a second account with the same handle in a domain with the platform’s error', async () => {
          await withStore('accounts-handle', async ({ repos }) => {
            expect(await repos.accounts.countAccounts()).toBe(0)
            await repos.accounts.putAccount(account('NICK'))
            expect(await repos.accounts.countAccounts()).toBe(1)
            expect(
              await outcome(() => repos.accounts.putAccount(account('OTHER', { handle: 'nick' }))),
            ).toBe('invalid_params {"handle":"account_handle_taken"}')
            expect(await repos.accounts.getAccount(account('OTHER').account_id)).toBeUndefined()
            expect(await repos.accounts.countAccounts()).toBe(1)
            // Replacing the same account is not a second account.
            await repos.accounts.putAccount(account('NICK', { display_name: 'Renamed' }))
            expect(await repos.accounts.getAccount(NICK)).toMatchObject({ display_name: 'Renamed' })
            expect(await repos.accounts.countAccounts()).toBe(1)
            // A handle is not another one's case: the two differ as identifiers.
            await repos.accounts.putAccount(account('UPPER', { handle: 'Nick' }))
            expect(await repos.accounts.findAccountByHandle('nick', 'team-a.com')).toMatchObject({
              account_id: NICK,
            })
            expect(await repos.accounts.findAccountByHandle('Nick', 'team-a.com')).toMatchObject({
              account_id: account('UPPER').account_id,
            })
            expect(await repos.accounts.countAccounts()).toBe(2)
            // A node is the platform of its own accounts, and of nobody else's.
            expect(
              await repos.accounts.listAccountIds(account('NICK').home_platform_node_id),
            ).toEqual([NICK, account('UPPER').account_id])
            expect(await repos.accounts.listAccountIds('im_0123456789ab')).toEqual([])
          })
        })

        it('answers a second identity for one login with the conflict the service names', async () => {
          await withStore('accounts-identity', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.accounts.putIdentity(identity('GH'))
            const again = identity('GH2', { subject: 'auth0|GH' })
            expect(await outcome(() => repos.accounts.putIdentity(again))).toBe(
              'oauth_identity_conflict',
            )
            expect(await repos.accounts.getIdentity(again.identity_id)).toBeUndefined()
          })
        })

        it('answers a second device for an account on one node with the platform’s error', async () => {
          await withStore('accounts-device', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.accounts.putDevice(device('ONE'))
            const again = device('TWO')
            expect(await outcome(() => repos.accounts.putDevice(again))).toBe(
              'invalid_params {"device":"account_already_mounted_on_node"}',
            )
            expect(await repos.accounts.getDevice(again.device_id)).toBeUndefined()
          })
        })

        it('keeps a row out when it names an account that does not exist', async () => {
          await withStore('accounts-orphan', async ({ repos }) => {
            expect(await outcome(() => repos.accounts.putIdentity(identity('ORPHAN')))).toBe(
              'driver error',
            )
            expect(await repos.accounts.getIdentity(identity('ORPHAN').identity_id)).toBeUndefined()
          })
        })

        it('lets exactly one of two racing writers bind a login', async () => {
          await withStore('accounts-race', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.accounts.putAccount(account('OTHER'))
            const raced = await Promise.allSettled([
              repos.accounts.putIdentity(identity('RACE1')),
              repos.accounts.putIdentity(
                identity('RACE2', {
                  account_id: account('OTHER').account_id,
                  subject: 'auth0|RACE1',
                }),
              ),
            ])
            expect(raced.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
            const [reason] = raced.flatMap((result) =>
              result.status === 'rejected' ? [result.reason] : [],
            )
            expect(isPlatformError(reason) && reason.code).toBe('oauth_identity_conflict')
            expect(await repos.accounts.listIdentities(NICK)).toHaveLength(1)
            expect(await repos.accounts.listIdentities(account('OTHER').account_id)).toHaveLength(0)
          })
        })
      })

      describe('the OAuth provider', () => {
        it('keeps the signing keys with their public halves as JSON', async () => {
          await withStore('signing-keys', async ({ repos: { signingKeys } }) => {
            const current = {
              kid: 'key-2026-01',
              alg: 'EdDSA' as const,
              public_jwk: {
                kty: 'OKP',
                crv: 'Ed25519',
                x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo',
                use: 'sig',
                alg: 'EdDSA',
              },
              private_jwk_enc: 'v1.AQID.BYTES.SIGNATURE',
              status: 'active' as const,
              created_at: at(1),
              rotated_at: null,
              expires_at: null,
            }
            const previous = {
              ...current,
              kid: 'key-2025-12',
              status: 'verify_only' as const,
              rotated_at: at(2),
            }
            await signingKeys.put(current)
            await signingKeys.put(previous)
            expect(await signingKeys.list()).toEqual([previous, current])
            await signingKeys.put({ ...current, status: 'retired', expires_at: at(3) })
            expect(await signingKeys.list().then((keys) => keys.at(-1))).toEqual({
              ...current,
              status: 'retired',
              expires_at: at(3),
            })
          })
        })

        it('keeps the provider’s instances, by id, by uid and by user code', async () => {
          await withStore('oidc-payloads', async ({ repos: { oidcPayloads: payloads } }) => {
            const now = new Date('2026-12-12T09:00:00.000Z')
            await payloads.put(
              'Session',
              'session-1',
              { accountId: 'acc_1', uid: 'uid-1' },
              { uid: 'uid-1' },
              now,
            )
            await payloads.put(
              'DeviceCode',
              'device-1',
              { userCode: 'WDJB-MJHT' },
              { userCode: 'WDJB-MJHT', expiresIn: 600 },
              now,
            )
            await payloads.put(
              'AccessToken',
              'opaque-1',
              { accountId: 'acc_1', grantId: 'grant-1' },
              { grantId: 'grant-1', expiresIn: 900 },
              now,
            )
            await payloads.put(
              'RefreshToken',
              'refresh-1',
              { accountId: 'acc_1', grantId: 'grant-1' },
              { grantId: 'grant-1' },
              now,
            )

            expect(await payloads.find('Session', 'session-1', now)).toEqual({
              accountId: 'acc_1',
              uid: 'uid-1',
            })
            expect(await payloads.findByUid('Session', 'uid-1', now)).toMatchObject({
              accountId: 'acc_1',
            })
            expect(await payloads.findByUserCode('DeviceCode', 'WDJB-MJHT', now)).toEqual({
              userCode: 'WDJB-MJHT',
            })
            // A uid is looked up within its model only.
            expect(await payloads.findByUid('Grant', 'uid-1', now)).toBeUndefined()

            // Consuming marks the instance with the time, as the provider reads it.
            await payloads.consume(
              'RefreshToken',
              'refresh-1',
              new Date('2026-12-12T09:05:00.000Z'),
            )
            expect(await payloads.find('RefreshToken', 'refresh-1', now)).toEqual({
              accountId: 'acc_1',
              grantId: 'grant-1',
              consumed: Date.parse('2026-12-12T09:05:00.000Z') / 1000,
            })

            // Each instance is gone at its own expiry.
            const minute10 = new Date('2026-12-12T09:10:00.000Z')
            expect(
              await payloads.findByUserCode('DeviceCode', 'WDJB-MJHT', minute10),
            ).toBeUndefined()
            expect(await payloads.find('AccessToken', 'opaque-1', minute10)).toBeDefined()
            const minute16 = new Date('2026-12-12T09:16:00.000Z')
            expect(await payloads.find('AccessToken', 'opaque-1', minute16)).toBeUndefined()
            expect(await payloads.find('Session', 'session-1', minute16)).toBeDefined()

            // Ending a grant ends every instance of it.
            await payloads.revokeByGrantId('grant-1')
            expect(await payloads.find('RefreshToken', 'refresh-1', now)).toBeUndefined()
            await payloads.destroy('Session', 'session-1')
            expect(await payloads.find('Session', 'session-1', now)).toBeUndefined()

            // What has expired is dropped, and nothing else is.
            await payloads.put(
              'Interaction',
              'old',
              { uid: 'uid-2' },
              { uid: 'uid-2', expiresIn: 60 },
              now,
            )
            await payloads.put('Interaction', 'live', { uid: 'uid-3' }, { uid: 'uid-3' }, now)
            expect(await payloads.prune(new Date('2026-12-12T09:02:00.000Z'))).toBe(1)
            expect(await payloads.find('Interaction', 'old', now)).toBeUndefined()
            expect(await payloads.find('Interaction', 'live', now)).toBeDefined()
            expect(await payloads.prune(now)).toBe(0)
          })
        })

        it('keeps the proofs that were used, apart from the rest and past their expiry', async () => {
          await withStore('oidc-replays', async ({ repos: { oidcPayloads: payloads }, db }) => {
            const now = new Date('2026-12-12T09:00:00.000Z')
            await payloads.put(
              'ReplayDetection',
              'digest-1',
              { jti: 'digest-1', iss: 'acc_1' },
              { expiresIn: 60 },
              now,
            )
            expect(await payloads.find('ReplayDetection', 'digest-1', now)).toEqual({
              jti: 'digest-1',
              iss: 'acc_1',
            })
            expect(await payloads.find('ReplayDetection', 'digest-2', now)).toBeUndefined()
            // The proof's entry is not among the provider's other instances.
            expect(await db.get(COUNT('oidc_provider_payloads'))).toMatchObject({ n: 0 })
            expect(await db.get(COUNT('oauth_jti_replay_cache'))).toMatchObject({ n: 1 })
            const minute2 = new Date('2026-12-12T09:02:00.000Z')
            expect(await payloads.find('ReplayDetection', 'digest-1', minute2)).toBeUndefined()
            expect(await payloads.prune(minute2)).toBe(1)
            expect(await db.get(COUNT('oauth_jti_replay_cache'))).toMatchObject({ n: 0 })
          })
        })
      })

      describe('a Space’s platform configuration and the grants on its objects', () => {
        it('records the configuration once, replaces it, and finds it by host', async () => {
          await withStore('space-configs', async ({ repos: { spaceConfigs } }) => {
            expect(await spaceConfigs.get('team')).toBeUndefined()
            const first = config('team')
            await spaceConfigs.put(first)
            expect(await spaceConfigs.get('team')).toEqual(first)
            // An ordinary IM Space opens the platform modules: one row, nothing moved.
            const opened = config('team', {
              enabled_modules_json: '["im","doc"]',
              updated_at: at(8),
            })
            await spaceConfigs.put(opened)
            expect(await spaceConfigs.get('team')).toEqual(opened)
            const local = config('zap', { host_domain: 'im_BBBBBBBBBBBB.local', slug: 'zap' })
            await spaceConfigs.put(local)
            expect(
              (await spaceConfigs.listByHost('team-a.com')).map(({ space_id }) => space_id),
            ).toEqual(['team'])
            expect(
              (await spaceConfigs.listByHost('im_BBBBBBBBBBBB.local')).map(
                ({ space_id }) => space_id,
              ),
            ).toEqual(['zap'])
            // A slug is not another one's case.
            await spaceConfigs.put(
              config('other', { host_domain: 'im_BBBBBBBBBBBB.local', slug: 'ZAP' }),
            )
            expect(
              (await spaceConfigs.listByHost('im_BBBBBBBBBBBB.local')).map(({ slug }) => slug),
            ).toEqual(['ZAP', 'zap'])
            expect(await spaceConfigs.delete('zap')).toBe(true)
            expect(await spaceConfigs.delete('zap')).toBe(false)
          })
        })

        it('keeps a receipt of a moved Space as the document it is', async () => {
          await withStore('space-configs-receipt', async ({ repos: { spaceConfigs } }) => {
            const receipt = {
              space_id: 'team',
              to: 'https://team-b.com',
              at: '2026-12-12T09:00:00.000Z',
              signature: 'eyJhbGciOiJFZERTQSJ9..sig',
            }
            await spaceConfigs.put(config('team', { migrated_to_json: JSON.stringify(receipt) }))
            const kept = await spaceConfigs.get('team')
            expect(typeof kept?.migrated_to_json).toBe('string')
            expect(JSON.parse(kept!.migrated_to_json!)).toEqual(receipt)
            expect(await spaceConfigs.get('no-receipt')).toBeUndefined()
          })
        })

        it('keeps the grants of a Space, and removes them with its configuration', async () => {
          await withStore('grants', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.spaceConfigs.put(config('team'))
            await repos.spaceConfigs.put(config('other'))
            const view = grant('VIEW', 'team')
            const review = grant('REVIEW', 'team', {
              override_mode: 'restrict',
              permission: 'approve',
              expires_at: at(20),
            })
            const elsewhere = grant('OTHER', 'other')
            for (const entry of [view, review, elsewhere]) await repos.grants.put(entry)
            expect(await repos.grants.list('team')).toEqual(
              [review, view].sort((left, right) => byBytes(left.grant_id, right.grant_id)),
            )
            // Replacing a grant does not add one.
            const edited = { ...view, permission: 'edit' as const }
            await repos.grants.put(edited)
            expect(await repos.grants.list('team')).toHaveLength(2)
            expect(await repos.grants.list('team')).toContainEqual(edited)
            expect(await repos.grants.delete('team', view.grant_id)).toBe(true)
            expect(await repos.grants.delete('team', view.grant_id)).toBe(false)
            // A grant is only ever removed from the Space it is in.
            expect(await repos.grants.delete('other', review.grant_id)).toBe(false)
            expect(await repos.grants.deleteForObject('team', review.object_uri)).toBe(1)
            expect(await repos.grants.list('team')).toEqual([])
            // The configuration is what a grant hangs by.
            await repos.grants.put(view)
            await repos.spaceConfigs.delete('team')
            expect(await repos.grants.list('team')).toEqual([])
            expect(await repos.grants.list('other')).toEqual([elsewhere])
          })
        })

        it('refuses a grant on a Space without a platform configuration', async () => {
          await withStore('grants-orphan', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            expect(await outcome(() => repos.grants.put(grant('ORPHAN', 'nowhere')))).toBe(
              'driver error',
            )
          })
        })
      })

      describe('the external login providers', () => {
        it('keeps a provider with its sealed secret, and lists the enabled ones apart', async () => {
          await withStore('oauth-providers', async ({ repos: { oauthProviders } }) => {
            const github = provider('github')
            const gitlab = provider('gitlab', false)
            await oauthProviders.put(github)
            await oauthProviders.put(gitlab)
            expect(await oauthProviders.getBySlug('github')).toEqual(github)
            expect(await oauthProviders.getBySlug('nope')).toBeUndefined()
            expect((await oauthProviders.list()).map(({ slug }) => slug)).toEqual([
              'github',
              'gitlab',
            ])
            expect(
              (await oauthProviders.list({ enabledOnly: true })).map(({ slug }) => slug),
            ).toEqual(['github'])
            const switched = provider('gitlab', true)
            await oauthProviders.put(switched)
            expect(
              (await oauthProviders.list({ enabledOnly: true })).map(({ slug }) => slug),
            ).toEqual(['github', 'gitlab'])
            expect(await oauthProviders.delete('prv_github')).toBe(true)
            expect(await oauthProviders.delete('prv_github')).toBe(false)
            expect(await oauthProviders.list()).toEqual([switched])
          })
        })

        it('answers a second provider under one slug with the platform’s error', async () => {
          await withStore('oauth-providers-slug', async ({ repos: { oauthProviders } }) => {
            await oauthProviders.put(provider('oidc'))
            const again = { ...provider('other'), slug: 'oidc' }
            expect(await outcome(() => oauthProviders.put(again))).toBe(
              'invalid_params {"slug":"oauth_provider_slug_taken"}',
            )
            expect(await oauthProviders.getBySlug('other')).toBeUndefined()
          })
        })
      })

      describe('blobs', () => {
        it('stores content by its hash, once, and reads it back whole or in part', async () => {
          await withStore('blobs', async ({ repos: { blobs } }) => {
            const first = await blobs.put('team', CONTENT, 'text/plain')
            expect(first).toEqual({
              space_id: 'team',
              sha256: digest(CONTENT),
              size: CONTENT.byteLength,
              media_type: 'text/plain',
              created_at: expect.any(String),
            })
            const again = await blobs.put('team', CONTENT, 'text/plain')
            expect(again.sha256).toBe(first.sha256)
            expect((await blobs.list('team')).map(({ sha256 }) => sha256)).toEqual([first.sha256])
            // Storing it again did not make it new again.
            expect((await blobs.stat('team', first.sha256))?.created_at).toBe(first.created_at)

            const whole = await blobs.read('team', first.sha256)
            expect(whole && digest(whole)).toBe(first.sha256)
            const part = await blobs.read('team', first.sha256, { start: 0, end: 12 })
            expect(part && new TextDecoder().decode(part)).toBe('搭档协作')
            const tail = await blobs.read('team', first.sha256, {
              start: CONTENT.byteLength - 4,
              end: CONTENT.byteLength,
            })
            expect(tail?.byteLength).toBe(4)
            // A range past the end of the content is empty, not a failure.
            expect(
              (await blobs.read('team', first.sha256, { start: 10, end: 5 }))?.byteLength,
            ).toBe(0)
            expect(
              (
                await blobs.read('team', first.sha256, {
                  start: CONTENT.byteLength + 10,
                  end: CONTENT.byteLength + 20,
                })
              )?.byteLength,
            ).toBe(0)

            expect(await blobs.stat('team', first.sha256)).toEqual(first)
            expect(await blobs.stat('team', digest(new Uint8Array([1])))).toBeUndefined()
            expect(await blobs.read('team', digest(new Uint8Array([1])))).toBeUndefined()
            // A blob is its Space's: the same content in another Space is another blob.
            expect(await blobs.read('other', first.sha256)).toBeUndefined()
            await blobs.put('other', CONTENT)
            expect(await blobs.list('other')).toHaveLength(1)
            expect(await blobs.list('team')).toHaveLength(1)
          })
        })

        it('keeps a blob while something refers to it, and removes it when nothing does', async () => {
          await withStore('blob-refs', async ({ repos: { blobs } }) => {
            const { sha256 } = await blobs.put('team', CONTENT)
            const file = 'obj:drive:team:drv_01HZX0FILE000000000000'
            const item = 'obj:work:team:wrk_01HZX0ITEM00000000000'
            await blobs.retain('team', sha256, file)
            await blobs.retain('team', sha256, item)
            expect(await blobs.delete('team', sha256)).toBe(false)
            expect(await blobs.release('team', sha256, file)).toBe(true)
            expect(await blobs.release('team', sha256, file)).toBe(false)
            // One holder is enough to keep it.
            expect(await blobs.delete('team', sha256)).toBe(false)
            expect(await blobs.release('team', sha256, item)).toBe(true)
            expect(await blobs.delete('team', sha256)).toBe(true)
            expect(await blobs.delete('team', sha256)).toBe(false)
            expect(await blobs.stat('team', sha256)).toBeUndefined()
            expect(await blobs.read('team', sha256)).toBeUndefined()
          })
        })

        it('refuses a key that is not a Space and a digest', async () => {
          await withStore('blob-keys', async ({ repos: { blobs } }) => {
            const { sha256 } = await blobs.put('team', CONTENT)
            expect(await outcome(() => blobs.read('../etc', sha256))).toBe('driver error')
            expect(await outcome(() => blobs.read('team', '../../etc/passwd'))).toBe('driver error')
            expect(await outcome(() => blobs.retain('team', sha256, ''))).toBe('driver error')
            expect(await blobs.list('team')).toHaveLength(1)
          })
        })
      })

      describe('the links between objects', () => {
        it('records a link once however it is asked again, and lists it from each side', async () => {
          await withStore('links', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.spaceConfigs.put(config('team'))
            const first = link('FIRST')
            expect(await repos.links.put(first)).toEqual({ created: true, link_id: first.link_id })
            // The same link under another id is the one that is already there.
            expect(await repos.links.put(link('AGAIN'))).toEqual({
              created: false,
              link_id: first.link_id,
            })
            const blocks = link('BLOCKS', { relation_type: 'blocks', context_snippet: null })
            await repos.links.put(blocks)
            const other = 'obj:work:team:wrk_01HZX0OTHER0000000000'
            const back = link('BACK', { source_uri: other })
            await repos.links.put(back)

            expect(await repos.links.listFrom('team', ITEM_URI)).toEqual([blocks, first])
            expect(await repos.links.listTo('team', DOC_URI)).toEqual([back, blocks, first])
            expect(await repos.links.listFrom('team', other)).toEqual([back])
            expect(await repos.links.listTo('team', ITEM_URI)).toEqual([])

            expect(await repos.links.delete('team', first.link_id)).toBe(true)
            expect(await repos.links.delete('team', first.link_id)).toBe(false)
            // A link is only ever removed from the Space it is in.
            expect(await repos.links.delete('other', blocks.link_id)).toBe(false)
            expect(await repos.links.deleteObject('team', DOC_URI)).toBe(2)
            expect(await repos.links.listTo('team', DOC_URI)).toEqual([])
          })
        })

        it('goes with the configuration of its Space, and cannot name one that is not there', async () => {
          await withStore('links-orphan', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            expect(
              await outcome(() => repos.links.put(link('ORPHAN', { space_id: 'nowhere' }))),
            ).toBe('driver error')
            await repos.spaceConfigs.put(config('team'))
            await repos.links.put(link('KEPT'))
            await repos.spaceConfigs.delete('team')
            expect(await repos.links.listFrom('team', ITEM_URI)).toEqual([])
          })
        })
      })

      describe('the inbox', () => {
        it('delivers a notice once to a recipient, and lists what is theirs newest first', async () => {
          await withStore('inbox', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            const other = account('OTHER')
            await repos.accounts.putAccount(other)
            await repos.spaceConfigs.put(config('team'))
            const older = notice('OLDER', {
              payload: { n: 1, text: '「已读」✓', nested: { a: null } },
            })
            const newer = notice('NEWER', { created_at: at(12) })
            const approval = notice('APPROV', {
              created_at: at(11),
              category: 'approval',
              source_domain: 'proposal',
              event_type: 'proposal.requested',
            })
            // A notice that belongs to no Space in particular is the system's own.
            const system = notice('SYSTEM', {
              created_at: at(9),
              space_id: null,
              category: 'invite_system',
              source_domain: 'platform',
              event_type: 'platform.loop_breaker',
              object_uri: ITEM_URI,
              actor_id: AGENT,
            })
            // The same key is the same notice to one recipient, and not to another.
            const yours = notice('YOURS', {
              recipient_id: other.account_id,
              dedup_key: older.dedup_key,
              created_at: at(13),
            })
            for (const item of [older, newer, approval, system, yours]) {
              expect(await repos.inbox.put(item)).toBe(true)
              expect(await repos.inbox.put({ ...item, inbox_id: id('inb', 'AGAIN') })).toBe(false)
            }
            expect(await repos.inbox.get(older.inbox_id)).toEqual(older)
            expect(await repos.inbox.get(yours.inbox_id)).toEqual(yours)

            const ids = (items: { inbox_id: string }[]) => items.map(({ inbox_id }) => inbox_id)
            expect(ids(await repos.inbox.list({ recipient_id: NICK }))).toEqual(
              ids([newer, approval, older, system]),
            )
            expect(
              ids(await repos.inbox.list({ recipient_id: NICK, category: 'approval' })),
            ).toEqual([approval.inbox_id])
            expect(ids(await repos.inbox.list({ recipient_id: other.account_id }))).toEqual([
              yours.inbox_id,
            ])
            // A page ends with what comes before the notice the next page starts at.
            const page = await repos.inbox.list({ recipient_id: NICK, limit: 2 })
            const rest = await repos.inbox.list({
              recipient_id: NICK,
              before: page.at(-1)!.inbox_id,
              limit: 2,
            })
            expect([...page, ...rest]).toEqual([newer, approval, older, system])
            // A cursor that names no notice of the recipient lists nothing after it.
            expect(await repos.inbox.list({ recipient_id: NICK, before: yours.inbox_id })).toEqual(
              [],
            )

            expect(await repos.inbox.unreadCount(NICK)).toBe(4)
            expect(await repos.inbox.unreadCount(NICK, 'approval')).toBe(1)
            expect(await repos.inbox.unreadCount(other.account_id)).toBe(1)
            // Only the recipient's own notices are marked, and only those named.
            expect(
              await repos.inbox.markRead(
                NICK,
                [older.inbox_id, newer.inbox_id, yours.inbox_id],
                at(20),
              ),
            ).toBe(2)
            expect(await repos.inbox.get(older.inbox_id)).toEqual({ ...older, read_at: at(20) })
            expect(await repos.inbox.get(yours.inbox_id)).toEqual(yours)
            expect(ids(await repos.inbox.list({ recipient_id: NICK, unread_only: true }))).toEqual(
              ids([approval, system]),
            )
            // With nothing named, every unread notice of the recipient is marked.
            expect(await repos.inbox.markRead(NICK, undefined, at(21))).toBe(2)
            expect(await repos.inbox.unreadCount(NICK)).toBe(0)
            expect(await repos.inbox.markUnread(NICK, [approval.inbox_id], null)).toBe(1)
            expect(await repos.inbox.unreadCount(NICK)).toBe(1)

            expect(await repos.inbox.archive(NICK, [system.inbox_id, older.inbox_id], at(22))).toBe(
              2,
            )
            // An archived notice is out of the inbox, and is listed only as archived.
            expect(ids(await repos.inbox.list({ recipient_id: NICK }))).toEqual(
              ids([newer, approval]),
            )
            expect(ids(await repos.inbox.list({ recipient_id: NICK, archived: true }))).toEqual(
              ids([older, system]),
            )
          })
        })

        it('refuses a notice of a category the inbox does not have, or to an account that is not there', async () => {
          await withStore('inbox-refused', async ({ repos }) => {
            expect(await outcome(() => repos.inbox.put(notice('NOBODY')))).toBe('driver error')
            await repos.accounts.putAccount(account('NICK'))
            await repos.spaceConfigs.put(config('team'))
            expect(
              await outcome(() =>
                repos.inbox.put(notice('ODD', { category: 'urgent' as InboxItem['category'] })),
              ),
            ).toBe('driver error')
            expect(await repos.inbox.list({ recipient_id: NICK })).toEqual([])
          })
        })
      })

      describe('comment threads', () => {
        it('keeps a thread with the anchor it hangs by, and its comments in order', async () => {
          await withStore('threads', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.spaceConfigs.put(config('team'))
            const first = thread('FIRST')
            const second = thread('SECOND', { created_at: at(12) })
            // A thread about a whole object hangs by nothing in it.
            const onItem = thread('ONITEM', {
              object_uri: ITEM_URI,
              anchor: null,
              created_at: at(10),
            })
            for (const item of [first, second, onItem]) await repos.threads.putThread(item)
            expect(await repos.threads.getThread(first.thread_id)).toEqual(first)
            expect(await repos.threads.getThread(onItem.thread_id)).toEqual(onItem)

            const ids = (items: { thread_id: string }[]) => items.map(({ thread_id }) => thread_id)
            expect(ids(await repos.threads.listThreads('team', DOC_URI))).toEqual(
              ids([first, second]),
            )
            expect(
              await repos.threads.setThreadStatus(
                'team',
                second.thread_id,
                'resolved',
                NICK,
                at(13),
              ),
            ).toBe(true)
            expect(await repos.threads.getThread(second.thread_id)).toEqual({
              ...second,
              status: 'resolved',
              resolved_by: NICK,
              resolved_at: at(13),
            })
            expect(ids(await repos.threads.listThreads('team', DOC_URI, 'open'))).toEqual([
              first.thread_id,
            ])
            expect(ids(await repos.threads.listThreads('team', DOC_URI, 'resolved'))).toEqual([
              second.thread_id,
            ])
            // A thread reopened no longer says who had resolved it.
            expect(
              await repos.threads.setThreadStatus('team', second.thread_id, 'open', NICK, at(14)),
            ).toBe(true)
            expect(await repos.threads.getThread(second.thread_id)).toEqual(second)
            expect(
              await repos.threads.setThreadStatus(
                'team',
                id('thr', 'NOWHERE'),
                'resolved',
                NICK,
                at(14),
              ),
            ).toBe(false)

            const one = comment('ONE')
            const two = comment('TWO', { created_at: at(15), reactions: {} })
            const removed = comment('REMOVED', { created_at: at(16), deleted_at: at(17) })
            const onSecond = comment('ONSECOND', { thread_id: second.thread_id })
            for (const item of [one, two, removed, onSecond]) await repos.threads.putComment(item)
            // A comment written again replaces it and adds none.
            await repos.threads.putComment(one)
            expect(await repos.threads.getComment(one.comment_id)).toEqual(one)
            expect(await repos.threads.listComments(first.thread_id)).toEqual([one, two, removed])
            expect(await repos.threads.listComments(second.thread_id)).toEqual([onSecond])
          })
        })

        it('keeps a comment out when its thread is not there', async () => {
          await withStore('threads-orphan', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.spaceConfigs.put(config('team'))
            expect(await outcome(() => repos.threads.putComment(comment('ORPHAN')))).toBe(
              'driver error',
            )
          })
        })
      })

      describe('proposals', () => {
        it('keeps who is to decide a proposal as its own rows, and decides it once', async () => {
          await withStore('proposals', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            const other = account('OTHER').account_id
            const third = account('THIRD').account_id
            await repos.accounts.putAccount(account('OTHER'))
            await repos.accounts.putAccount(account('THIRD'))
            await repos.spaceConfigs.put(config('team'))
            const first = proposal('FIRST')
            const second = proposal('SECOND', {
              created_at: at(12),
              reviewer_ids: [third],
              primary_uri: DOC_URI,
            })
            const both = proposal('BOTHR', { created_at: at(13), reviewer_ids: [other, third] })
            for (const item of [first, second, both]) await repos.proposals.put(item)
            // Who is to decide is what the proposal says now, and not what it said.
            await repos.proposals.put({ ...first, reviewer_ids: [other, third] })
            const reviewed = { ...first, reviewer_ids: [other, third] }
            expect(await repos.proposals.get(first.proposal_id)).toEqual(reviewed)

            const ids = (items: Proposal[]) => items.map(({ proposal_id }) => proposal_id)
            expect(ids(await repos.proposals.list('team', { reviewer_id: other }))).toEqual(
              ids([reviewed, both]),
            )
            // A reviewer is found exactly: a prefix of an id, or other case, is nobody.
            expect(ids(await repos.proposals.list('team', { reviewer_id: third }))).toEqual(
              ids([reviewed, second, both]),
            )
            expect(await repos.proposals.list('team', { reviewer_id: NICK })).toEqual([])
            expect(ids(await repos.proposals.list('team', { status: 'pending' }))).toEqual(
              ids([reviewed, second, both]),
            )
            expect(await repos.proposals.list('team', { target_uri: DOC_URI })).toEqual([second])
            expect(await repos.proposals.list('other')).toEqual([])

            expect(
              await repos.proposals.decide(first.proposal_id, 'approved', other, '同意', at(14)),
            ).toBe(true)
            expect(await repos.proposals.get(first.proposal_id)).toEqual({
              ...reviewed,
              status: 'approved',
              decided_by: other,
              decision_note: '同意',
              decided_at: at(14),
              updated_at: at(14),
            })
            // A proposal that is decided is not decided again.
            expect(
              await repos.proposals.decide(first.proposal_id, 'rejected', third, null, at(15)),
            ).toBe(false)
            expect(await repos.proposals.get(first.proposal_id)).toMatchObject({
              status: 'approved',
            })
            expect(
              await repos.proposals.decide(
                second.proposal_id,
                'changes_requested',
                third,
                null,
                at(15),
              ),
            ).toBe(true)
            expect(
              await repos.proposals.decide(both.proposal_id, 'withdrawn', NICK, null, at(16)),
            ).toBe(true)
            expect(
              ids(await repos.proposals.list('team', { reviewer_id: other, status: 'pending' })),
            ).toEqual([])
            expect(ids(await repos.proposals.list('team', { status: 'approved' }))).toEqual(
              ids([reviewed]),
            )
          })
        })

        it('keeps a proposal out while it names a reviewer that is not there', async () => {
          await withStore('proposals-orphan', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.spaceConfigs.put(config('team'))
            const ghost = proposal('ORPHAN', { reviewer_ids: [account('GHOST').account_id] })
            expect(await outcome(() => repos.proposals.put(ghost))).toBe('driver error')
            expect(await repos.proposals.get(ghost.proposal_id)).toBeUndefined()
          })
        })
      })

      describe('work runs', () => {
        it('keeps a run, and one step at each of its numbers', async () => {
          await withStore('runs', async ({ repos }) => {
            await repos.accounts.putAccount(
              account('AGENT', { kind: 'agent', handle: 'coworker-01' }),
            )
            await repos.spaceConfigs.put(config('team'))
            const first = run('FIRST')
            const second = run('SECOND', {
              target_uri: DOC_URI,
              started_at: at(12),
              updated_at: at(12),
            })
            for (const item of [first, second]) await repos.runs.putRun(item)
            expect(await repos.runs.getRun(first.run_id)).toEqual(first)
            expect(await repos.runs.listRuns('team', ITEM_URI)).toEqual([first])

            const one = step('ONE', first.run_id, 1)
            const two = step('TWO', first.run_id, 2, {
              status: 'running',
              label: '提出修复',
              detail: null,
            })
            await repos.runs.putStep(one)
            await repos.runs.putStep(two)
            expect(await repos.runs.listSteps(first.run_id)).toEqual([one, two])
            // A step written again replaces it, as a run has one step at a number.
            await repos.runs.putStep({ ...two, status: 'completed', timestamp: at(13) })
            expect(await repos.runs.listSteps(first.run_id)).toEqual([
              one,
              { ...two, status: 'completed', timestamp: at(13) },
            ])
            // Another step at a number that is taken is the platform's own error.
            const clash = step('CLASH', first.run_id, 2)
            expect(await outcome(() => repos.runs.putStep(clash))).toBe(
              'invalid_params {"seq":"work_run_step_seq_taken"}',
            )
            expect(await repos.runs.getStep(clash.step_id)).toBeUndefined()
            expect(
              await outcome(() => repos.runs.putStep(step('ORPHAN', id('run', 'NOWHERE'), 1))),
            ).toBe('driver error')

            expect(await repos.runs.setStepStatus(two.step_id, 'failed', '未能复现', at(14))).toBe(
              true,
            )
            expect(await repos.runs.getStep(two.step_id)).toMatchObject({
              status: 'failed',
              detail: '未能复现',
              timestamp: at(14),
            })
            expect(
              await repos.runs.setStepStatus(id('stp', 'NOWHERE'), 'failed', null, at(14)),
            ).toBe(false)
          })
        })
      })

      describe('projects, cycles and work items', () => {
        it('keeps a project, its cycles and its items, and gives every item a number of its own', async () => {
          await withStore('work', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.accounts.putAccount(
              account('AGENT', { kind: 'agent', handle: 'coworker-01' }),
            )
            await repos.accounts.putAccount(account('OTHER'))
            await repos.spaceConfigs.put(config('team'))
            await repos.spaceConfigs.put(config('other'))
            for (const suffix of ['ONE', 'TWO', 'THREE'])
              await repos.docs.putDocument(
                document({ doc_id: id('doc', `BODY${suffix}`), kind: 'work_item_body' }),
              )

            const core = project('CORE', {
              access_tags: ['tag_core'],
              tag_permissions: { tag_rev: 'approve' },
            })
            // A name in small letters sorts after a capital one, as bytes read.
            const web = project('WEB', { name: 'design', description: 'The site' })
            for (const one of [core, web]) await repos.projects.putProject(one)
            expect(await repos.projects.getProject(core.project_id)).toEqual(core)
            expect((await repos.projects.listProjects('team')).map(({ name }) => name)).toEqual([
              'Project CORE',
              'design',
            ])
            expect(await repos.projects.listProjects('other')).toEqual([])
            // A key is taken once in a Space, and is another project's in another Space.
            expect(
              await outcome(() =>
                repos.projects.putProject(project('CORE', { project_id: id('prj', 'AGAIN') })),
              ),
            ).toBe('driver error')
            await repos.projects.putProject(
              project('CORE', { project_id: id('prj', 'THERE'), space_id: 'other' }),
            )
            expect(
              await outcome(() =>
                repos.projects.putProject(
                  project('GHOST', { created_by: account('NOBODY').account_id }),
                ),
              ),
            ).toBe('driver error')

            // Numbers are taken one at a time: five taken at once are five different ones.
            const taken = await Promise.all([
              repos.projects.takeItemNumber(core.project_id),
              repos.projects.takeItemNumber(core.project_id),
              repos.projects.takeItemNumber(core.project_id),
              repos.projects.takeItemNumber(core.project_id),
              repos.projects.takeItemNumber(core.project_id),
            ])
            expect(taken.sort()).toEqual([1, 2, 3, 4, 5])
            expect((await repos.projects.getProject(core.project_id))!.next_item_seq).toBe(6)
            expect(await outcome(() => repos.projects.takeItemNumber(id('prj', 'NOWHERE')))).toBe(
              'not_found',
            )

            const sprint = cycle('ONE')
            await repos.projects.putCycle(sprint)
            await repos.projects.putCycle(cycle('TWO', { name: 'Sprint 0', starts_at: at(15) }))
            expect(await repos.projects.getCycle(sprint.cycle_id)).toEqual(sprint)
            expect(
              (await repos.projects.listCycles(PROJECT_ID)).map(({ cycle_id }) => cycle_id),
            ).toEqual([id('cyc', 'TWO'), sprint.cycle_id])
            expect(await repos.projects.listCycles(web.project_id)).toEqual([])
            expect(
              await outcome(() =>
                repos.projects.putCycle(cycle('ORPHAN', { project_id: id('prj', 'NOWHERE') })),
              ),
            ).toBe('driver error')

            const one = item('ONE', 1, { sort_rank: 'V', cycle_id: sprint.cycle_id })
            const two = item('TWO', 2, {
              sort_rank: 'W',
              status: 'in_progress',
              status_category: 'in_progress',
              type: 'bug',
              priority: 'p0',
              title: '多跳路由权限缺陷',
              search_tokens: searchTokens('多跳路由权限缺陷 CORE-2'),
            })
            const archived = item('THREE', 3, {
              sort_rank: 'X',
              parent_item_id: one.item_id,
              archived_at: at(19),
            })
            for (const each of [one, two, archived]) await repos.works.putItem(each)
            expect(await repos.works.getItem(two.item_id)).toEqual(two)
            const ids = (items: WorkItemRecord[]) => items.map(({ item_id }) => item_id)
            const list = (filter: Partial<Parameters<WorkItemStore['listItems']>[1]> = {}) =>
              repos.works.listItems('team', { project_id: PROJECT_ID, ...filter })
            // A board reads by rank, and an archived item is not on it.
            expect(ids(await list())).toEqual(ids([one, two]))
            expect(ids(await list({ status: 'todo' }))).toEqual(ids([one]))
            expect(ids(await list({ status: ['todo', 'in_progress'] }))).toEqual(ids([one, two]))
            expect(ids(await list({ status: ['in_progress'] }))).toEqual(ids([two]))
            // One account among the assignees, read the way each database keeps a JSON array.
            expect(ids(await list({ assignee_id: AGENT }))).toEqual(ids([one, two]))
            expect(await list({ assignee_id: OTHER.account_id })).toEqual([])
            expect(ids(await list({ assignee_id: AGENT, status: 'in_progress' }))).toEqual(
              ids([two]),
            )
            expect(ids(await list({ parent_item_id: 'none' }))).toEqual(ids([one, two]))
            expect(await list({ parent_item_id: one.item_id })).toEqual([])
            expect(ids(await list({ parent_item_id: one.item_id, archived: true }))).toEqual(
              ids([archived]),
            )
            expect(ids(await list({ archived: true }))).toEqual(ids([archived]))
            expect(ids(await list({ cycle_id: sprint.cycle_id }))).toEqual(ids([one]))
            expect(ids(await list({ type: 'bug', priority: 'p0' }))).toEqual(ids([two]))
            expect(ids(await list({ limit: 1 }))).toEqual(ids([one]))
            expect(await repos.works.listItems('other', { project_id: PROJECT_ID })).toEqual([])

            expect(await repos.works.byKey('team', 'CORE-2')).toEqual(two)
            expect(await repos.works.byKey('team', 'WEB-2')).toBeUndefined()
            expect(await repos.works.byBodyDoc(two.description_doc_id)).toEqual(two)
            expect(await repos.works.byBodyDoc(DOC_ID)).toBeUndefined()

            // A change is written on the version the caller read, and moves the version on.
            expect(
              await repos.works.setItemFields(
                two.item_id,
                1,
                {
                  status: 'done',
                  status_category: 'done',
                  assignee_ids: [AGENT, OTHER.account_id],
                },
                at(20),
              ),
            ).toBe(true)
            expect(await repos.works.getItem(two.item_id)).toMatchObject({
              version: 2,
              status: 'done',
              status_category: 'done',
              assignee_ids: [AGENT, OTHER.account_id],
              updated_at: at(20),
            })
            expect(await repos.works.setItemFields(two.item_id, 1, { title: '改写' }, at(21))).toBe(
              false,
            )
            expect((await repos.works.getItem(two.item_id))!.title).toBe('多跳路由权限缺陷')
            await repos.works.setItemFields(archived.item_id, 1, { archived_at: null }, at(21))
            expect(ids(await list())).toEqual(ids([one, two, archived]))

            // What stands behind the service's own checks.
            expect(
              await outcome(() =>
                repos.works.putItem(
                  item('CLASH', 2, { project_id: web.project_id, item_key: 'CORE-2' }),
                ),
              ),
            ).toBe('driver error')
            await repos.works.putItem(
              item('THERE', 2, {
                project_id: web.project_id,
                item_key: 'WEB-2',
                description_doc_id: id('doc', 'BODYONE'),
              }),
            )
            for (const wrong of unchecked<Record<string, unknown>[]>([
              { status_category: 'finished' },
              { priority: 'p9' },
              { type: 'epic' },
              { reporter_id: account('NOBODY').account_id },
              { parent_item_id: id('wrk', 'NOWHERE') },
              { cycle_id: id('cyc', 'NOWHERE') },
              { description_doc_id: id('doc', 'NOWHERE') },
              { project_id: id('prj', 'NOWHERE') },
            ]))
              expect(
                await outcome(() =>
                  repos.works.putItem(
                    // Everything else about the item is sound, so that it is the wrong value that is refused.
                    item(
                      'WRONG',
                      9,
                      unchecked({ description_doc_id: id('doc', 'BODYONE'), ...wrong }),
                    ),
                  ),
                ),
              ).toBe('driver error')
            expect(await repos.works.getItem(id('wrk', 'WRONG'))).toBeUndefined()

            await repos.works.setRanks([
              { item_id: two.item_id, sort_rank: 'A' },
              { item_id: archived.item_id, sort_rank: 'B' },
            ])
            expect(ids(await list())).toEqual(ids([two, archived, one]))

            // A project takes its cycles and its items with it.
            expect(await repos.projects.deleteProject('team', web.project_id)).toBe(true)
            expect(await repos.projects.deleteProject('team', web.project_id)).toBe(false)
            expect(await repos.works.listItems('team', { project_id: web.project_id })).toEqual([])
            expect(await repos.works.deleteItem('team', one.item_id)).toBe(true)
            expect(await repos.works.deleteItem('team', one.item_id)).toBe(false)
            expect(await repos.works.getItem(one.item_id)).toBeUndefined()
            // The body is a document of the `doc` module's, and is not removed with the item by the database.
            expect(await repos.docs.getDocument(one.description_doc_id)).toBeDefined()
          })
        })

        it('orders a board by the bytes of its ranks, the same on either database', async () => {
          await withStore('board', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.accounts.putAccount(
              account('AGENT', { kind: 'agent', handle: 'coworker-01' }),
            )
            await repos.spaceConfigs.put(config('team'))
            await repos.projects.putProject(project('CORE'))
            await repos.docs.putDocument(document({ kind: 'work_item_body' }))

            // One hundred moves in one column: to the front, to the back, and between neighbours.
            let seed = 20261212
            const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
            let ranks: string[] = []
            for (let move = 0; move < 100; move += 1) {
              const place =
                move % 5 === 4
                  ? Math.floor(next() * (ranks.length + 1))
                  : Math.min([0, ranks.length, 1, 2, 3][move % 5]!, ranks.length)
              const rank = rankBetween(
                place === 0 ? null : ranks[place - 1]!,
                place === ranks.length ? null : ranks[place]!,
              )
              // No room left between two neighbours: the column is numbered again.
              if (rank === null) {
                ranks = spreadRanks(ranks.length + 1)
                continue
              }
              ranks.splice(place, 0, rank)
            }
            expect(ranks).toHaveLength(100)
            for (let at = 1; at < ranks.length; at += 1)
              expect(
                compareRanks(ranks[at - 1]!, ranks[at]!),
                `${ranks[at - 1]} ${ranks[at]}`,
              ).toBeLessThan(0)
            // Capital and small letters, digits and symbols: everything a byte order puts in its place.
            const written = [...ranks, ...spreadRanks(100)].join('')
            for (const kind of [/[A-Z]/, /[a-z]/, /[0-9]/, /[-_]/]) expect(written).toMatch(kind)
            for (const rank of ranks) expect(rank.length).toBeLessThanOrEqual(9)

            // Written back to front, so that nothing but the rank can put them in order.
            const items = ranks.map((sort_rank, at) =>
              item(`B${String(at).padStart(3, '0')}`, at + 1, {
                sort_rank,
                description_doc_id: DOC_ID,
              }),
            )
            for (const each of [...items].reverse()) await repos.works.putItem(each)
            const board = await repos.works.listItems('team', { project_id: PROJECT_ID })
            expect(board.map(({ sort_rank }) => sort_rank)).toEqual(ranks)
            expect(new Set(board.map(({ item_id }) => item_id)).size).toBe(100)
          })
        })

        it('forgets a Tag of the Space in the projects and the items that name it', async () => {
          await withStore('work-tags', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.accounts.putAccount(
              account('AGENT', { kind: 'agent', handle: 'coworker-01' }),
            )
            await repos.spaceConfigs.put(config('team'))
            await repos.docs.putDocument(document({ kind: 'work_item_body' }))
            await repos.projects.putProject(
              project('CORE', {
                access_tags: ['tag_gone', 'tag_core'],
                tag_permissions: { tag_gone: 'approve' },
              }),
            )
            await repos.projects.putProject(project('WEB', { access_tags: ['tag_gone'] }))
            await repos.projects.putProject(project('OPS'))
            await repos.works.putItem(
              item('ONE', 1, { tag_ids: ['tag_gone', 'tag_core'], description_doc_id: DOC_ID }),
            )
            await repos.works.putItem(item('TWO', 2, { description_doc_id: DOC_ID }))

            expect(await repos.projects.forgetTag('team', 'tag_gone')).toBe(2)
            expect(await repos.works.forgetTag('team', 'tag_gone')).toBe(1)
            const core = (await repos.projects.getProject(PROJECT_ID))!
            expect(core.access_tags).toEqual(['tag_core'])
            expect(core.tag_permissions).toEqual({})
            // By the bytes of their names: CORE, OPS, WEB.
            expect(
              (await repos.projects.listProjects('team')).map(({ access_tags }) => access_tags),
            ).toEqual([['tag_core'], [], []])
            expect((await repos.works.getItem(id('wrk', 'ONE')))!.tag_ids).toEqual(['tag_core'])
            // Nothing was done to an item: its version is what it was.
            expect((await repos.works.getItem(id('wrk', 'ONE')))!.version).toBe(1)
            // A Tag that nothing names any more is forgotten again without a word.
            expect(await repos.projects.forgetTag('team', 'tag_gone')).toBe(0)
            expect(await repos.works.forgetTag('team', 'tag_gone')).toBe(0)
          })
        })
      })

      describe('saved views', () => {
        it('keeps a view for the Space or for whoever made it, and shows each only to them', async () => {
          await withStore('views', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.accounts.putAccount(account('OTHER'))
            await repos.spaceConfigs.put(config('team'))
            await repos.projects.putProject(project('CORE'))
            const shared = view('SHARED')
            const mine = view('MINE', { visibility: 'private' })
            const theirs = view('THEIRS', { visibility: 'private', created_by: OTHER.account_id })
            const loose = view('LOOSE', { project_id: null, layout: 'list', group_by: null })
            for (const each of [shared, mine, theirs, loose]) await repos.views.put(each)
            expect(await repos.views.get(shared.view_id)).toEqual(shared)

            const ids = (views: SavedViewRecord[]) => views.map(({ view_id }) => view_id)
            // By the bytes of their names: LOOSE, MINE, SHARED, THEIRS. A private view is its maker's alone.
            expect(ids(await repos.views.list('team', undefined, NICK))).toEqual(
              ids([loose, mine, shared]),
            )
            expect(ids(await repos.views.list('team', PROJECT_ID, NICK))).toEqual(
              ids([mine, shared]),
            )
            expect(ids(await repos.views.list('team', PROJECT_ID, OTHER.account_id))).toEqual(
              ids([shared, theirs]),
            )
            expect(ids(await repos.views.list('team', null, OTHER.account_id))).toEqual(
              ids([loose]),
            )
            expect(await repos.views.list('other', undefined, NICK)).toEqual([])
            for (const wrong of unchecked<Record<string, unknown>[]>([
              { layout: 'grid' },
              { visibility: 'secret' },
            ]))
              expect(await outcome(() => repos.views.put(view('WRONG', wrong)))).toBe(
                'driver error',
              )
            expect(await repos.views.delete('team', mine.view_id)).toBe(true)
            expect(await repos.views.delete('team', mine.view_id)).toBe(false)
            expect(await repos.views.get(mine.view_id)).toBeUndefined()
          })
        })
      })

      describe('the drive', () => {
        it('keeps folders and files, the versions of a file, and reads names in the order of their bytes', async () => {
          await withStore('drive', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.accounts.putAccount(account('OTHER'))
            await repos.spaceConfigs.put(config('team'))
            await repos.spaceConfigs.put(config('other'))
            const docs = node('DOCS', {
              kind: 'folder',
              name: 'docs',
              size_bytes: 0,
              latest_sha256: null,
              mime_type: null,
            })
            const zeta = node('ZETA', { name: 'Zeta.md', parent_id: docs.node_id })
            const alpha = node('ALPHA', { name: 'alpha.md', parent_id: docs.node_id })
            const han = node('HAN', { name: '中文.md', parent_id: docs.node_id, mime_type: null })
            const inner = node('INNER', {
              kind: 'folder',
              name: 'inner',
              parent_id: docs.node_id,
              size_bytes: 0,
              latest_sha256: null,
            })
            const nested = node('NESTED', {
              name: 'nested.png',
              parent_id: inner.node_id,
              mime_type: 'image/png',
            })
            const root = node('ROOT', {
              name: 'root.txt',
              search_tokens: searchTokens('待审阅 root'),
            })
            const elsewhere = node('THERE', { space_id: 'other' })
            const all = [docs, zeta, alpha, han, inner, nested, root, elsewhere]
            for (const each of all) await repos.drive.putNode(each)
            expect(await repos.drive.getNode(zeta.node_id)).toEqual(zeta)

            const names = async (parentId: string | null) =>
              (await repos.drive.listChildren('team', parentId)).map(({ name }) => name)
            // Folders first, and then names as their bytes read: `Z` before `_`-like small letters, and Chinese last.
            expect(await names(null)).toEqual(['docs', 'root.txt'])
            expect(await names(docs.node_id)).toEqual(['inner', 'Zeta.md', 'alpha.md', '中文.md'])
            expect(await names(inner.node_id)).toEqual(['nested.png'])
            expect(
              (await repos.drive.listChildren('team', zeta.node_id)).map(({ name }) => name),
            ).toEqual([])
            expect(await repos.drive.childNamed('team', docs.node_id, 'alpha.md')).toEqual(alpha)
            expect(await repos.drive.childNamed('team', null, 'alpha.md')).toBeUndefined()
            expect(
              (await repos.drive.ancestors(nested.node_id)).map(({ node_id }) => node_id),
            ).toEqual([inner.node_id, docs.node_id])
            expect(await repos.drive.ancestors(docs.node_id)).toEqual([])
            expect((await repos.drive.listFiles('team')).map(({ name }) => name)).toEqual([
              'Zeta.md',
              'alpha.md',
              'nested.png',
              'root.txt',
              '中文.md',
            ])
            // The latest versions of the files: 12 bytes each, and a folder is nothing. Another Space's are not counted.
            expect(await repos.drive.usage('team')).toBe(12 * 5)

            await repos.drive.putVersion(nodeVersion(zeta, 1))
            const second = nodeVersion(zeta, 2)
            await repos.drive.putVersion(second)
            await repos.drive.putVersion({ ...second, sha256: 'b'.repeat(64) })
            expect(
              (await repos.drive.listVersions(zeta.node_id)).map(({ version, sha256 }) => [
                version,
                sha256,
              ]),
            ).toEqual([
              [1, zeta.latest_sha256],
              [2, 'b'.repeat(64)],
            ])
            // A third version of the file is kept like the others.
            expect(await outcome(() => repos.drive.putVersion(nodeVersion(zeta, 3)))).toBe('passed')
            expect(
              await outcome(() =>
                repos.drive.putVersion({
                  ...nodeVersion(zeta, 3),
                  node_id: id('drv', 'NOWHERE'),
                }),
              ),
            ).toBe('driver error')

            for (const wrong of unchecked<Record<string, unknown>[]>([
              { kind: 'symlink' },
              { parent_id: id('drv', 'NOWHERE') },
              { created_by: account('NOBODY').account_id },
              { default_member_permission: 'approve' },
            ]))
              expect(await outcome(() => repos.drive.putNode(node('WRONG', wrong)))).toBe(
                'driver error',
              )

            // A folder takes what is inside it with it, and a file its versions.
            expect(await repos.drive.deleteNode('team', inner.node_id)).toBe(true)
            expect(await repos.drive.getNode(nested.node_id)).toBeUndefined()
            expect(await repos.drive.getNode(docs.node_id)).toBeDefined()
            await repos.drive.deleteNode('team', zeta.node_id)
            expect(await repos.drive.listVersions(zeta.node_id)).toEqual([])
            expect(await repos.drive.deleteNode('team', zeta.node_id)).toBe(false)
            expect(await repos.drive.usage('team')).toBe(12 * 3)
          })
        })

        it('forgets a Tag of the Space in the folders that name it', async () => {
          await withStore('drive-tags', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.spaceConfigs.put(config('team'))
            await repos.drive.putNode(
              node('DOCS', {
                kind: 'folder',
                access_tags: ['tag_gone'],
                tag_permissions: { tag_gone: 'edit', tag_core: 'view' },
              }),
            )
            await repos.drive.putNode(node('OPEN', { kind: 'folder' }))
            await repos.drive.putNode(node('FILE', { access_tags: ['tag_gone'] }))
            expect(await repos.drive.forgetTag('team', 'tag_gone')).toBe(2)
            const docs = (await repos.drive.getNode(id('drv', 'DOCS')))!
            expect(docs.access_tags).toEqual([])
            expect(docs.tag_permissions).toEqual({ tag_core: 'view' })
            expect((await repos.drive.getNode(id('drv', 'FILE')))!.access_tags).toEqual([])
            expect(await repos.drive.forgetTag('team', 'tag_gone')).toBe(0)
          })
        })
      })

      describe('external links', () => {
        it('keeps a link once, and brings it up to date when it is reported again', async () => {
          await withStore('external-links', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.spaceConfigs.put(config('team'))
            await repos.spaceConfigs.put(config('other'))
            const first = extLink('FIRST')
            const build = extLink('BUILD', {
              kind: 'ci',
              external_ref: 'run-9',
              title: 'build',
              url: 'https://ci.example.test/acme/runs/9',
              status: 'success',
              created_at: at(22),
              updated_at: at(22),
            })
            expect(await repos.externalLinks.put(first)).toEqual({
              created: true,
              ext_link_id: first.ext_link_id,
            })
            expect(await repos.externalLinks.put(build)).toEqual({
              created: true,
              ext_link_id: build.ext_link_id,
            })
            expect(await repos.externalLinks.get(first.ext_link_id)).toEqual(first)

            // The same link, reported again with a new state: the same row, saying the new state.
            const merged = extLink('AGAIN', {
              status: 'merged',
              title: 'Fix: reconnect with backoff',
              meta: { sha: 'cd34' },
              created_at: at(23),
              updated_at: at(23),
            })
            expect(await repos.externalLinks.put(merged)).toEqual({
              created: false,
              ext_link_id: first.ext_link_id,
            })
            expect(await repos.externalLinks.get(first.ext_link_id)).toEqual({
              ...merged,
              ext_link_id: first.ext_link_id,
              created_at: first.created_at,
            })
            // The same pull request on another object is another link.
            expect(
              (await repos.externalLinks.put(extLink('OTHER', { object_uri: DOC_URI }))).created,
            ).toBe(true)
            // The same pull request in another Space is that Space's own link.
            expect(
              (await repos.externalLinks.put(extLink('ELSEWHERE', { space_id: 'other' }))).created,
            ).toBe(true)

            const ids = (links: ExternalLinkRecord[]) => links.map(({ ext_link_id }) => ext_link_id)
            expect(ids(await repos.externalLinks.list('team', ITEM_URI))).toEqual([
              first.ext_link_id,
              build.ext_link_id,
            ])
            expect(ids(await repos.externalLinks.list('team', DOC_URI))).toEqual([
              id('ext', 'OTHER'),
            ])
            // Every pull request of the Space, on whatever object it hangs; and of one kind only.
            expect(ids(await repos.externalLinks.listByKind('team', 'pr'))).toEqual([
              first.ext_link_id,
              id('ext', 'OTHER'),
            ])
            expect(ids(await repos.externalLinks.listByKind('team', 'ci'))).toEqual([
              build.ext_link_id,
            ])
            expect(ids(await repos.externalLinks.listByKind('other', 'pr'))).toEqual([
              id('ext', 'ELSEWHERE'),
            ])
            expect(await repos.externalLinks.listByKind('other', 'ci')).toEqual([])
            expect(
              await repos.externalLinks.list('team', 'obj:work:team:wrk_01HZX0NOWHERE000000000'),
            ).toEqual([])
            for (const wrong of unchecked<Record<string, unknown>[]>([
              { kind: 'issue' },
              { space_id: 'nowhere' },
            ]))
              expect(await outcome(() => repos.externalLinks.put(extLink('WRONG', wrong)))).toBe(
                'driver error',
              )
            expect(await repos.externalLinks.delete('team', build.ext_link_id)).toBe(true)
            expect(await repos.externalLinks.delete('team', build.ext_link_id)).toBe(false)
            expect(ids(await repos.externalLinks.list('team', ITEM_URI))).toEqual([
              first.ext_link_id,
            ])
            expect(await repos.externalLinks.listByKind('team', 'ci')).toEqual([])
          })
        })
      })

      describe('webhook endpoints and deliveries', () => {
        it('keeps one endpoint for a provider and a Space, and writes each delivery down once', async () => {
          await withStore('webhooks', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.spaceConfigs.put(config('team'))
            const github = endpoint('github')
            await repos.webhooks.putEndpoint(github)
            expect(await repos.webhooks.getEndpoint('team', 'github')).toEqual(github)
            expect(await repos.webhooks.getEndpoint('team', 'gitlab')).toBeUndefined()
            // Registered again: the same endpoint, with the secret it was given this time.
            const again = { ...github, secret_sealed: 'v1.BgYH.AAAA.BBBB', created_at: at(23) }
            await repos.webhooks.putEndpoint(again)
            expect(await repos.webhooks.getEndpoint('team', 'github')).toEqual(again)
            for (const wrong of unchecked<Record<string, unknown>[]>([
              { provider: 'bitbucket' },
              { space_id: 'nowhere' },
              { created_by: account('NOBODY').account_id },
            ]))
              expect(
                await outcome(() =>
                  repos.webhooks.putEndpoint(unchecked<WebhookEndpoint>({ ...github, ...wrong })),
                ),
              ).toBe('driver error')

            // A delivery is written down once: the second time its id is seen, it is not.
            expect(await repos.webhooks.recordDelivery(delivery('github', 'd-1'))).toBe(true)
            expect(
              await repos.webhooks.recordDelivery(delivery('github', 'd-1', { result: 'again' })),
            ).toBe(false)
            expect(await repos.webhooks.recordDelivery(delivery('gitea', 'd-1'))).toBe(true)
            expect(
              await repos.webhooks.recordDelivery(
                delivery('github', 'd-0', { received_at: at(10) }),
              ),
            ).toBe(true)
            expect(
              await outcome(() =>
                repos.webhooks.recordDelivery(
                  unchecked<WebhookDelivery>({
                    ...delivery('github', 'd-2'),
                    provider: 'bitbucket',
                  }),
                ),
              ),
            ).toBe('driver error')
            // What is older than the keeper of the ids needs is forgotten, and nothing newer.
            expect(await repos.webhooks.forgetDeliveries(at(12))).toBe(1)
            expect(
              await repos.webhooks.recordDelivery(
                delivery('github', 'd-0', { received_at: at(10) }),
              ),
            ).toBe(true)
            expect(await repos.webhooks.recordDelivery(delivery('github', 'd-1'))).toBe(false)

            expect(await repos.webhooks.deleteEndpoint('team', 'github')).toBe(true)
            expect(await repos.webhooks.deleteEndpoint('team', 'github')).toBe(false)
            expect(await repos.webhooks.getEndpoint('team', 'github')).toBeUndefined()
          })
        })
      })

      describe('the audit log', () => {
        it('is appended to, and never changed or removed, not even by the database', async () => {
          await withStore('audit', async ({ repos, db }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.accounts.putAccount(
              account('AGENT', { kind: 'agent', handle: 'coworker-01' }),
            )
            await repos.spaceConfigs.put(config('team'))
            const first = audit('FIRST')
            const second = audit('SECOND', {
              created_at: at(12),
              actor_id: AGENT,
              actor_kind: 'agent',
              action: 'work.transition',
              target_uri: ITEM_URI,
              before_summary: 'in_review',
              after_summary: 'done',
              proposal_id: id('prop', 'FIRST'),
            })
            const third = audit('THIRD', {
              created_at: at(13),
              action: 'work.update',
              target_uri: ITEM_URI,
              before_summary: null,
              after_summary: '{"assignee":"acc_other"}',
            })
            for (const item of [first, second, third]) await repos.audit.append(item)
            // An entry that is already there is not written a second time.
            await repos.audit.append(first)
            const ids = (items: AuditEntry[]) => items.map(({ audit_id }) => audit_id)
            expect(await repos.audit.list('team')).toEqual([third, second, first])
            expect(ids(await repos.audit.list('team', { target_uri: ITEM_URI }))).toEqual(
              ids([third, second]),
            )
            expect(ids(await repos.audit.list('team', { actor_id: AGENT }))).toEqual(ids([second]))
            expect(await repos.audit.list('team', { limit: 2 })).toEqual([third, second])
            expect(await repos.audit.list('other')).toEqual([])

            expect(
              await outcome(() =>
                db.run(`UPDATE audit_logs SET "after_summary" = ? WHERE "audit_id" = ?`, [
                  '改写',
                  first.audit_id,
                ]),
              ),
            ).toBe('driver error')
            expect(
              await outcome(() =>
                db.run(`DELETE FROM audit_logs WHERE "audit_id" = ?`, [first.audit_id]),
              ),
            ).toBe('driver error')
            expect(await repos.audit.list('team')).toEqual([third, second, first])
            // An entry names an account that is there.
            const ghost = audit('ORPHAN', { actor_id: account('GHOST').account_id })
            expect(await outcome(() => repos.audit.append(ghost))).toBe('driver error')
          })
        })

        it('outlives the configuration of its Space, which everything else hangs by', async () => {
          await withStore('audit-outlives', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.accounts.putAccount(account('OTHER'))
            await repos.accounts.putAccount(
              account('AGENT', { kind: 'agent', handle: 'coworker-01' }),
            )
            await repos.spaceConfigs.put(config('team'))
            const kept = run('KEPT')
            const keptThread = thread('KEPT')
            await repos.links.put(link('KEPT'))
            await repos.inbox.put(notice('KEPT'))
            await repos.threads.putThread(keptThread)
            await repos.threads.putComment(comment('KEPT', { thread_id: keptThread.thread_id }))
            await repos.proposals.put(proposal('KEPT'))
            await repos.runs.putRun(kept)
            await repos.runs.putStep(step('KEPT', kept.run_id, 1))
            await repos.docs.putDocument(document())
            await repos.docs.appendUpdate(
              update(1, CONTENT, { is_snapshot: true, is_milestone: true }),
            )
            await repos.docs.putSuggestion(suggestion('KEPT'))
            await repos.docs.putDocument(
              document({ doc_id: id('doc', 'BODYKEPT'), kind: 'work_item_body' }),
            )
            const keptFolder = node('KEPTFOLDR', {
              kind: 'folder',
              size_bytes: 0,
              latest_sha256: null,
            })
            const keptFile = node('KEPTFILE', { parent_id: keptFolder.node_id })
            await repos.projects.putProject(project('KEPT'))
            await repos.projects.putCycle(cycle('KEPT', { project_id: id('prj', 'KEPT') }))
            await repos.works.putItem(item('KEPT', 7, { project_id: id('prj', 'KEPT') }))
            await repos.views.put(view('KEPT', { project_id: id('prj', 'KEPT') }))
            await repos.drive.putNode(keptFolder)
            await repos.drive.putNode(keptFile)
            await repos.drive.putVersion(nodeVersion(keptFile, 1))
            await repos.externalLinks.put(extLink('KEPT'))
            await repos.webhooks.putEndpoint(endpoint('github'))
            await repos.webhooks.recordDelivery(delivery('github', 'kept'))
            await repos.audit.append(audit('KEPT'))

            await repos.spaceConfigs.delete('team')
            expect(await repos.links.listFrom('team', ITEM_URI)).toEqual([])
            expect(await repos.inbox.list({ recipient_id: NICK })).toEqual([])
            expect(await repos.threads.listThreads('team', DOC_URI)).toEqual([])
            expect(await repos.threads.listComments(keptThread.thread_id)).toEqual([])
            expect(await repos.proposals.list('team')).toEqual([])
            expect(await repos.runs.listRuns('team', ITEM_URI)).toEqual([])
            expect(await repos.runs.listSteps(kept.run_id)).toEqual([])
            expect(await repos.docs.getDocument(DOC_ID)).toBeUndefined()
            expect(await repos.docs.countUpdates(DOC_ID)).toBe(0)
            expect(await repos.docs.listSuggestions(DOC_ID)).toEqual([])
            expect(await repos.projects.listProjects('team')).toEqual([])
            expect(await repos.projects.getCycle(id('cyc', 'KEPT'))).toBeUndefined()
            expect(await repos.works.getItem(id('wrk', 'KEPT'))).toBeUndefined()
            expect(await repos.views.get(id('vw', 'KEPT'))).toBeUndefined()
            expect(await repos.drive.getNode(keptFolder.node_id)).toBeUndefined()
            // A folder takes what is inside it with it, and a file its versions.
            expect(await repos.drive.getNode(keptFile.node_id)).toBeUndefined()
            expect(await repos.drive.listVersions(keptFile.node_id)).toEqual([])
            expect(await repos.externalLinks.get(id('ext', 'KEPT'))).toBeUndefined()
            expect(await repos.webhooks.getEndpoint('team', 'github')).toBeUndefined()
            expect(
              await outcome(() => repos.webhooks.recordDelivery(delivery('github', 'later'))),
            ).toBe('driver error')
            // What was done is still what was done.
            expect(await repos.audit.list('team')).toEqual([audit('KEPT')])
          })
        })
      })

      describe('search', () => {
        it('finds a document by a two-character word, a longer one, a word and a number, the same on either database', async () => {
          await withStore('search', async ({ repos, db }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.spaceConfigs.put(config('team'))
            await repos.spaceConfigs.put(config('other'))
            const write = (suffix: string, text: string, spaceId = 'team', minute = 12) =>
              repos.docs.putDocument(
                document({
                  doc_id: id('doc', suffix),
                  space_id: spaceId,
                  title: text,
                  search_tokens: searchTokens(text),
                  created_at: at(minute),
                  updated_at: at(minute),
                }),
              )
            await write('ROUTE', '多跳路由权限缺陷')
            await write('JOIN', 'PendingJoin 幂等重试 CORE-108')
            await write('REVIEW', '权限 待审阅', 'team', 13)
            await write('ELSEWHERE', '权限缺陷', 'other')
            const found = (suffix: string) => `obj:doc:team:${id('doc', suffix)}`
            const find = async (q: string, terms: SearchTerms = {}) =>
              (await repos.search.search({ space_id: 'team', tokens: tokenize(q), terms })).map(
                ({ object_uri }) => object_uri,
              )

            // The newest comes first, and a Space's documents are that Space's alone.
            expect(await find('权限')).toEqual([found('REVIEW'), found('ROUTE')])
            expect(await find('多跳路由')).toEqual([found('ROUTE')])
            expect(await find('缺陷')).toEqual([found('ROUTE')])
            // A word is asked for in any case, and a number is one term.
            expect(await find('pendingjoin 幂等')).toEqual([found('JOIN')])
            expect(await find('CORE-108')).toEqual([found('JOIN')])
            expect(await find('108')).toEqual([found('JOIN')])
            expect(
              await repos.search.search({ space_id: 'team', tokens: tokenize('CORE-108') }),
            ).toEqual([
              {
                module: 'doc',
                object_uri: found('JOIN'),
                title: 'PendingJoin 幂等重试 CORE-108',
                updated_at: at(12),
              },
            ])
            // A word still being typed finds what completes it.
            expect(await find('pen', { prefixLast: true })).toEqual([found('JOIN')])
            expect(await find('权', { prefixLast: true })).toEqual([
              found('REVIEW'),
              found('ROUTE'),
            ])
            // Every term has to be there, and words that gave no term find nothing.
            expect(await find('权限 路由 待审阅')).toEqual([])
            expect(await find('!!! ...')).toEqual([])
            // A search asks the modules it names.
            expect(
              await repos.search.search({
                space_id: 'team',
                tokens: tokenize('权限'),
                modules: ['work'],
              }),
            ).toEqual([])

            // What a document says now is what it is found by.
            await repos.docs.setDocumentState(id('doc', 'REVIEW'), 0, {
              version: 1,
              plain_text_cache: '已归档',
              search_tokens: searchTokens('已归档'),
              updated_by: NICK,
              updated_at: at(14),
            })
            expect(await find('权限')).toEqual([found('ROUTE')])
            expect(await find('已归档')).toEqual([found('REVIEW')])
            // An archived document is not a candidate, and a deleted one is gone.
            await db.run(`UPDATE documents SET "archived_at" = ? WHERE "doc_id" = ?`, [
              at(15),
              id('doc', 'REVIEW'),
            ])
            expect(await find('已归档')).toEqual([])
            await write('GONE', '一次性', 'team', 16)
            expect(await find('一次性')).toEqual([found('GONE')])
            await db.run(`DELETE FROM documents WHERE "doc_id" = ?`, [id('doc', 'GONE')])
            expect(await find('一次性')).toEqual([])
          })
        })

        it('finds a work item by its number and a file by its name, each by its module', async () => {
          await withStore('search-modules', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.accounts.putAccount(
              account('AGENT', { kind: 'agent', handle: 'coworker-01' }),
            )
            await repos.spaceConfigs.put(config('team'))
            await repos.spaceConfigs.put(config('other'))
            await repos.projects.putProject(project('CORE'))
            await repos.docs.putDocument(document({ kind: 'work_item_body' }))
            await repos.works.putItem(
              item('JOIN', 108, {
                title: 'PendingJoin 幂等重试',
                search_tokens: searchTokens('PendingJoin 幂等重试 CORE-108'),
                description_doc_id: DOC_ID,
              }),
            )
            await repos.works.putItem(
              item('ROUTE', 109, {
                title: '多跳路由权限缺陷',
                search_tokens: searchTokens('多跳路由权限缺陷'),
                description_doc_id: DOC_ID,
                updated_at: at(19),
              }),
            )
            await repos.drive.putNode(
              node('ROUTE', {
                kind: 'folder',
                name: '路由设计',
                size_bytes: 0,
                latest_sha256: null,
                search_tokens: searchTokens('路由设计'),
              }),
            )
            await repos.drive.putNode(node('THERE', { space_id: 'other', name: '权限' }))
            const find = async (q: string, modules?: ('doc' | 'work' | 'drive')[]) =>
              (
                await repos.search.search({
                  space_id: 'team',
                  tokens: tokenize(q),
                  ...(modules ? { modules } : {}),
                })
              ).map(({ module, object_uri }) => `${module} ${object_uri}`)
            const join = `work obj:work:team:${id('wrk', 'JOIN')}`
            const route = `work obj:work:team:${id('wrk', 'ROUTE')}`
            const folder = `drive obj:drive:team:${id('drv', 'ROUTE')}`
            // The newest comes first, and each module is asked for its own tables.
            expect(await find('权限', ['work'])).toEqual([route])
            expect(await find('路由')).toEqual([folder, route])
            expect(await find('路由', ['work'])).toEqual([route])
            expect(await find('路由', ['drive'])).toEqual([folder])
            expect(await find('路由', ['doc'])).toEqual([])
            expect(await find('CORE-108')).toEqual([join])
            expect(await find('108', ['work'])).toEqual([join])
            expect(await find('pendingjoin', ['work'])).toEqual([join])
            expect(await find('pendingjoin', ['drive'])).toEqual([])
            // An archived item is not a candidate.
            await repos.works.setItemFields(id('wrk', 'ROUTE'), 1, { archived_at: at(20) }, at(20))
            expect(await find('缺陷', ['work'])).toEqual([])
          })
        })
      })

      describe('documents and the history of their updates', () => {
        it('keeps the bytes of an update exactly, whatever is in them', async () => {
          await withStore('doc-updates', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.spaceConfigs.put(config('team'))
            await repos.docs.putDocument(document())
            // Every byte value, then a run past what a database keeps on one page.
            const large = new Uint8Array(70_000)
            for (let n = 0; n < 256; n += 1) large[n] = n
            large.set(new TextEncoder().encode('搭档协作空间 — Yjs\n'), 256)
            await repos.docs.appendUpdate(
              update(1, large, { is_snapshot: true, is_milestone: true }),
            )
            await repos.docs.appendUpdate(update(2, new Uint8Array([0x00, 0xff, 0x00])))

            const first = await repos.docs.updatesAfter(DOC_ID, 0)
            expect(first.map(({ seq }) => seq)).toEqual([1, 2])
            expect(first[0]).toEqual({
              doc_id: DOC_ID,
              seq: 1,
              is_snapshot: true,
              is_milestone: true,
              payload: large,
              created_at: at(8),
            })
            const second = await repos.docs.latestUpdate(DOC_ID)
            expect(second?.payload).toBeInstanceOf(Uint8Array)
            expect(Array.from(second!.payload)).toEqual([0, 255, 0])
            expect(await repos.docs.countUpdates(DOC_ID)).toBe(2)

            // A second update at a number is the conflict it is, and replaces nothing.
            expect(
              await outcome(() => repos.docs.appendUpdate(update(2, new Uint8Array([9])))),
            ).toBe('block_or_version_conflict')
            expect(Array.from((await repos.docs.latestUpdate(DOC_ID))!.payload)).toEqual([
              0, 255, 0,
            ])
            // An update of a document that is not there is not kept.
            expect(
              await outcome(() =>
                repos.docs.appendUpdate({ ...update(1, large), doc_id: id('doc', 'NOWHERE') }),
              ),
            ).toBe('driver error')
            expect(await repos.docs.updatesAfter(id('doc', 'NOWHERE'), 0)).toEqual([])
          })
        })

        it('moves a document to a new version only from the version it is at', async () => {
          await withStore('doc-version', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.spaceConfigs.put(config('team'))
            await repos.docs.putDocument(document())
            const text = '客户端重连采用指数退避机制'
            const state = (version: number) => ({
              version,
              plain_text_cache: text,
              search_tokens: searchTokens(text),
              updated_by: NICK,
              updated_at: at(9),
            })
            expect(await repos.docs.setDocumentState(DOC_ID, 0, state(1))).toBe(true)
            expect(await repos.docs.getDocument(DOC_ID)).toEqual(document(state(1)))
            // A writer that still believes the document is at 0 changes nothing.
            expect(await repos.docs.setDocumentState(DOC_ID, 0, state(2))).toBe(false)
            expect(await repos.docs.getDocument(DOC_ID)).toEqual(document(state(1)))
            expect(await repos.docs.setDocumentState(DOC_ID, 1, state(2))).toBe(true)
            // The title moves without a version: a document's name is not its content.
            expect(
              await repos.docs.setDocumentTitle(DOC_ID, 'im-proto 网络规范（修订）', NICK, at(10)),
            ).toBe(true)
            expect(await repos.docs.getDocument(DOC_ID)).toMatchObject({
              title: 'im-proto 网络规范（修订）',
              version: 2,
              updated_at: at(10),
            })
            expect(
              await repos.docs.setDocumentTitle(id('doc', 'NOWHERE'), 'Nowhere', NICK, at(10)),
            ).toBe(false)
          })
        })

        it('lists the documents of a collection, and those of none, in their order', async () => {
          await withStore('doc-collections', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.spaceConfigs.put(config('team'))
            await repos.spaceConfigs.put(config('other'))
            const specs: DocCollection = {
              collection_id: id('col', 'SPECS'),
              space_id: 'team',
              name: '研发规范',
              icon: '📚',
              access_tags: ['tag_core'],
              tag_match_mode: 'all',
              default_member_permission: 'suggest',
              tag_permissions: { tag_rev: 'approve' },
              sort_order: 0,
              created_by: NICK,
              created_at: at(7),
            }
            const guides: DocCollection = {
              ...specs,
              collection_id: id('col', 'GUIDES'),
              name: '指南',
              icon: null,
              access_tags: [],
              tag_match_mode: 'any',
              default_member_permission: 'edit',
              tag_permissions: {},
              sort_order: 1,
            }
            await repos.docs.putCollection(specs)
            await repos.docs.putCollection(guides)
            expect(await repos.docs.getCollection(specs.collection_id)).toEqual(specs)
            expect(await repos.docs.getCollection(id('col', 'NOWHERE'))).toBeUndefined()
            expect(await repos.docs.listCollections('team')).toEqual([specs, guides])
            expect(await repos.docs.listCollections('other')).toEqual([])

            const inSpecs = document({
              doc_id: id('doc', 'INSPECS'),
              collection_id: specs.collection_id,
              sort_order: 1,
              created_at: at(8),
            })
            const loose = document()
            const later = document({ doc_id: id('doc', 'LATER'), created_at: at(9) })
            const elsewhere = document({
              doc_id: id('doc', 'ELSEWHERE'),
              space_id: 'other',
              created_at: at(6),
            })
            for (const doc of [inSpecs, loose, later, elsewhere]) await repos.docs.putDocument(doc)
            const ids = (docs: DocumentRecord[]) => docs.map(({ doc_id }) => doc_id)
            expect(ids(await repos.docs.listDocuments('team', null))).toEqual(ids([loose, later]))
            expect(await repos.docs.listDocuments('team', specs.collection_id)).toEqual([inSpecs])
            expect(ids(await repos.docs.listDocuments('other', null))).toEqual(ids([elsewhere]))
            expect(await repos.docs.listDocuments('team', id('col', 'NOWHERE'))).toEqual([])
          })
        })

        it('lists only the pages and the templates in the library’s tree, and removes a document whole', async () => {
          await withStore('doc-kept-by-modules', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.spaceConfigs.put(config('team'))
            const kept: DocCollection = {
              collection_id: id('col', 'KEPT'),
              space_id: 'team',
              name: '研发规范',
              icon: null,
              access_tags: ['tag_core', 'tag_rev'],
              tag_match_mode: 'any',
              default_member_permission: 'edit',
              tag_permissions: { tag_rev: 'approve' },
              sort_order: 0,
              created_by: NICK,
              created_at: at(7),
            }
            await repos.docs.putCollection(kept)
            const page = document()
            // The body of a work item is a document that a module keeps. It is reached through the item, and is not in the tree.
            const body = document({
              doc_id: id('doc', 'BODY'),
              kind: 'work_item_body',
              created_at: at(9),
            })
            const template = document({
              doc_id: id('doc', 'TEMPLATE'),
              kind: 'template',
              created_at: at(10),
            })
            for (const doc of [page, body, template]) await repos.docs.putDocument(doc)
            const ids = (docs: DocumentRecord[]) => docs.map(({ doc_id }) => doc_id)
            expect(ids(await repos.docs.listDocuments('team', null))).toEqual(
              ids([page, body, template]),
            )
            expect(ids(await repos.docs.listDocuments('team', null, ['page', 'template']))).toEqual(
              ids([page, template]),
            )
            expect(ids(await repos.docs.listDocuments('team', null, ['work_item_body']))).toEqual([
              body.doc_id,
            ])

            // A document that is removed takes its history and the index of its suggestions with it.
            await repos.docs.appendUpdate(
              update(1, new Uint8Array([1, 2]), { doc_id: body.doc_id }),
            )
            await repos.docs.putSuggestion(suggestion('BODY', { doc_id: body.doc_id }))
            expect(await repos.docs.deleteDocument(body.doc_id)).toBe(true)
            expect(await repos.docs.deleteDocument(body.doc_id)).toBe(false)
            expect(await repos.docs.getDocument(body.doc_id)).toBeUndefined()
            expect(await repos.docs.updatesAfter(body.doc_id, 0)).toEqual([])
            expect(await repos.docs.listSuggestions(body.doc_id)).toEqual([])
            // The others are where they were.
            expect(ids(await repos.docs.listDocuments('team', null))).toEqual(ids([page, template]))

            // A Tag that is gone is forgotten by every collection that named it, and by nothing that did not.
            expect(await repos.docs.forgetTag('team', 'tag_core')).toBe(1)
            expect(await repos.docs.getCollection(kept.collection_id)).toEqual({
              ...kept,
              access_tags: ['tag_rev'],
            })
            expect(await repos.docs.forgetTag('team', 'tag_rev')).toBe(1)
            expect(await repos.docs.getCollection(kept.collection_id)).toEqual({
              ...kept,
              access_tags: [],
              tag_permissions: {},
            })
            expect(await repos.docs.forgetTag('team', 'tag_core')).toBe(0)
            expect(await repos.docs.forgetTag('other', 'tag_core')).toBe(0)
          })
        })

        it('reads the document as it was at a version, until that history is folded away', async () => {
          await withStore('doc-history', async ({ repos }) => {
            await repos.accounts.putAccount(account('NICK'))
            await repos.spaceConfigs.put(config('team'))
            await repos.docs.putDocument(document())
            const bytes = (fill: number) => new Uint8Array(64).fill(fill)
            // The document as it began, and a patch: both are kept for good.
            await repos.docs.appendUpdate(
              update(1, bytes(1), { is_snapshot: true, is_milestone: true }),
            )
            await repos.docs.appendUpdate(update(2, bytes(2)))
            await repos.docs.appendUpdate(update(3, bytes(3)))
            await repos.docs.appendUpdate(
              update(4, bytes(4), { is_snapshot: true, is_milestone: true }),
            )
            await repos.docs.appendUpdate(update(5, bytes(5)))
            const seqs = (updates: DocUpdateRow[] | undefined) => updates?.map(({ seq }) => seq)
            expect(seqs(await repos.docs.stateAt(DOC_ID, 0))).toBeUndefined()
            expect(seqs(await repos.docs.stateAt(DOC_ID, 3))).toEqual([1, 2, 3])
            expect(seqs(await repos.docs.stateAt(DOC_ID, 4))).toEqual([4])
            expect(seqs(await repos.docs.stateAt(DOC_ID, 5))).toEqual([4, 5])

            // Fold 3 up to 6 into 6: the ordinary updates before it go, the
            // milestones in between stay, and 6 is a snapshot to read from.
            await repos.docs.appendUpdate(update(6, bytes(6)))
            expect(await repos.docs.compact(DOC_ID, 3, 6, bytes(60))).toBe(2)
            const kept = await repos.docs.updatesAfter(DOC_ID, 0)
            expect(
              kept.map(({ seq, is_snapshot, is_milestone }) => [seq, is_snapshot, is_milestone]),
            ).toEqual([
              [1, true, true],
              [2, false, false],
              [4, true, true],
              [6, true, false],
            ])
            expect(Array.from(kept.at(-1)!.payload)).toEqual(Array.from(bytes(60)))
            expect(seqs(await repos.docs.stateAt(DOC_ID, 2))).toEqual([1, 2])
            expect(seqs(await repos.docs.stateAt(DOC_ID, 4))).toEqual([4])
            expect(seqs(await repos.docs.stateAt(DOC_ID, 6))).toEqual([6])
            // Versions 3 and 5 cannot be read any more: an older snapshot is not
            // the document at that version.
            expect(await repos.docs.stateAt(DOC_ID, 3)).toBeUndefined()
            expect(await repos.docs.stateAt(DOC_ID, 5)).toBeUndefined()
            expect(await repos.docs.countUpdates(DOC_ID)).toBe(4)
            // Folding what is not there folds nothing.
            expect(await outcome(() => repos.docs.compact(DOC_ID, 7, 9, bytes(9)))).toBe(
              'not_found',
            )
            expect(await repos.docs.countUpdates(DOC_ID)).toBe(4)
          })
        })

        it('keeps the index of a revision suggestion without its text, and decides it once', async () => {
          await withStore('doc-suggestions', async ({ repos, db }) => {
            await repos.accounts.putAccount(account('NICK'))
            const other = account('OTHER').account_id
            await repos.accounts.putAccount(account('OTHER'))
            await repos.spaceConfigs.put(config('team'))
            await repos.docs.putDocument(document())
            const first = suggestion('FIRST')
            const second = suggestion('SECOND', {
              created_at: at(10),
              linked_uri: null,
              summary: '',
            })
            await repos.docs.putSuggestion(first)
            await repos.docs.putSuggestion(second)
            expect(await repos.docs.getSuggestion(first.suggestion_id)).toEqual(first)
            const ids = (items: DocSuggestion[]) => items.map(({ suggestion_id }) => suggestion_id)
            expect(ids(await repos.docs.listSuggestions(DOC_ID))).toEqual(ids([first, second]))

            expect(
              await repos.docs.decideSuggestion(first.suggestion_id, 'accepted', other, at(11)),
            ).toBe(true)
            expect(await repos.docs.getSuggestion(first.suggestion_id)).toEqual({
              ...first,
              status: 'accepted',
              decided_by: other,
              decided_at: at(11),
            })
            expect(
              await repos.docs.decideSuggestion(first.suggestion_id, 'rejected', NICK, at(12)),
            ).toBe(false)
            expect(ids(await repos.docs.listSuggestions(DOC_ID, 'open'))).toEqual(ids([second]))
            expect(ids(await repos.docs.listSuggestions(DOC_ID, 'accepted'))).toEqual(ids([first]))

            // A suggestion hangs by its document, and by a proposal that is there.
            expect(
              await outcome(() =>
                repos.docs.putSuggestion(
                  suggestion('ORPHAN', { proposal_id: id('prop', 'NOWHERE') }),
                ),
              ),
            ).toBe('driver error')
            await repos.proposals.put(proposal('DECIDE'))
            const bundled = suggestion('BUNDLED', { proposal_id: id('prop', 'DECIDE') })
            await repos.docs.putSuggestion(bundled)
            expect(await repos.docs.getSuggestion(bundled.suggestion_id)).toEqual(bundled)
            // A collection that goes leaves the documents that were in it.
            const collection: DocCollection = {
              collection_id: id('col', 'GOING'),
              space_id: 'team',
              name: '待删',
              icon: null,
              access_tags: [],
              tag_match_mode: 'any',
              default_member_permission: 'edit',
              tag_permissions: {},
              sort_order: 0,
              created_by: NICK,
              created_at: at(6),
            }
            await repos.docs.putCollection(collection)
            await repos.docs.putDocument({ ...document(), collection_id: collection.collection_id })
            await db.run(`DELETE FROM doc_collections WHERE "collection_id" = ?`, [
              collection.collection_id,
            ])
            expect(await repos.docs.getDocument(DOC_ID)).toMatchObject({ collection_id: null })
          })
        })
      })

      describe('what the kernel writes and reads back', () => {
        it('keeps a flag, a time to the millisecond, a JSON document and text in any script', async () => {
          await withStore('values', async ({ repos }) => {
            const who = account('UNICODE', {
              display_name: '陈搭档 🤝 Ångström "quoted" \\ backslash\ttab',
              created_at: '2026-12-12T09:10:11.123Z',
              updated_at: '2026-12-12T23:59:59.999Z',
            })
            await repos.accounts.putAccount(who)
            const capabilities = '{"a":[1,2,{"b":null}],"s":"中","q":"\\""}'
            const mounted = device('UNICODE', {
              account_id: who.account_id,
              capabilities_json: capabilities,
            })
            await repos.accounts.putDevice(mounted)
            const unverified = identity('FALSE', {
              account_id: who.account_id,
              email_verified: false,
              verified_email: null,
            })
            await repos.accounts.putIdentity(unverified)
            expect(await repos.accounts.getAccount(who.account_id)).toEqual(who)
            expect(await repos.accounts.getDevice(mounted.device_id)).toEqual(mounted)
            expect(await repos.accounts.getIdentity(unverified.identity_id)).toEqual(unverified)
          })
        })

        it('orders identifiers and times by their bytes, as identifiers and not as words', async () => {
          await withStore('ordering', async ({ db, repos }) => {
            // `-`, a digit, an upper-case letter, `_` and a lower-case letter:
            // a locale would fold the case and read `_` as a word character.
            const handles = ['ab_underscore', 'ab-Upper', 'ab-lower', 'ab-digit', 'ab-dash']
            for (const handle of handles)
              await repos.accounts.putAccount(account(handle.toUpperCase(), { handle }))
            expect(
              (await db.all(`SELECT "handle" FROM accounts ORDER BY "handle"`)).map(
                ({ handle }) => handle,
              ),
            ).toEqual([...handles].sort(byBytes))
            // A handle that differs only in case is another handle, and finds no account.
            expect(
              await repos.accounts.findAccountByHandle('ab-upper', 'team-a.com'),
            ).toBeUndefined()
            expect(
              await repos.accounts.findAccountByHandle('ab-Upper', 'team-a.com'),
            ).toMatchObject({ account_id: account('AB-UPPER').account_id })

            const times = [
              '2026-12-12T09:00:00.001Z',
              '2026-12-12T09:00:00.000Z',
              '2026-12-12T09:00:00.002Z',
            ]
            const spaces = ['b-second', 'a-first', 'c-third']
            for (const [n, space_id] of spaces.entries())
              await repos.spaceConfigs.put(
                config(space_id, { created_at: times[n!]!, updated_at: times[n!]! }),
              )
            expect(
              (await repos.spaceConfigs.listByHost('team-a.com')).map(({ space_id }) => space_id),
            ).toEqual(['a-first', 'b-second', 'c-third'])
            // A time is read back to the millisecond it was written with.
            expect(await repos.spaceConfigs.get('a-first')).toMatchObject({ created_at: times[1] })
          })
        })

        it('keeps what a transaction wrote when it returns, and nothing when it throws', async () => {
          await withStore('transactions', async (store) => {
            const { db, repos } = store
            await db.transaction(async () => {
              await repos.accounts.putAccount(account('KEPT'))
              await repos.spaceConfigs.put(config('kept'))
              await store.kv.set('rooms:v1:host:kept', SPACE_RECORD)
            })
            expect(await repos.accounts.getAccount(account('KEPT').account_id)).toBeDefined()
            expect(await repos.spaceConfigs.get('kept')).toBeDefined()
            expect(await store.kv.get('rooms:v1:host:kept')).toEqual(SPACE_RECORD)

            await expect(
              db.transaction(async () => {
                await repos.accounts.putAccount(account('DROPPED'))
                await repos.spaceConfigs.put(config('dropped'))
                await store.kv.set('rooms:v1:host:dropped', SPACE_RECORD)
                throw new Error('nothing of this stays')
              }),
            ).rejects.toThrow('nothing of this stays')
            expect(await repos.accounts.getAccount(account('DROPPED').account_id)).toBeUndefined()
            expect(await repos.spaceConfigs.get('dropped')).toBeUndefined()
            expect(await store.kv.get('rooms:v1:host:dropped')).toBeUndefined()

            // The store is whole after a failure: the next transaction is a normal one.
            const counted = await db.transaction(async (tx) => {
              await repos.accounts.putAccount(account('AFTER'))
              return tx.get(COUNT('accounts'))
            })
            expect(counted).toMatchObject({ n: 2 })
          })
        })

        it('reads inside a transaction what it has written but not yet committed', async () => {
          await withStore('transactions-read-your-writes', async ({ db, repos }) => {
            const seen = await db.transaction(async () => {
              await repos.accounts.putAccount(account('INSIDE'))
              return repos.accounts.getAccount(account('INSIDE').account_id)
            })
            expect(seen).toMatchObject({ account_id: account('INSIDE').account_id })
            // A transaction inside a transaction is the same one.
            await db
              .transaction(async () => {
                await repos.accounts.putAccount(account('OUTER'))
                await db.transaction(async () => {
                  await repos.accounts.putAccount(account('INNER'))
                })
                throw new Error('the inner one is rolled back with the outer one')
              })
              .catch(() => undefined)
            expect(await repos.accounts.getAccount(account('OUTER').account_id)).toBeUndefined()
            expect(await repos.accounts.getAccount(account('INNER').account_id)).toBeUndefined()
          })
        })

        it('says whether the work asking is inside a transaction that has not committed', async () => {
          await withStore('transactions-open', async ({ db, repos }) => {
            expect(db.inTransaction).toBe(false)
            await db.transaction(async () => {
              expect(db.inTransaction).toBe(true)
              await repos.accounts.putAccount(account('OUTER'))
              // A transaction inside a transaction is the same one, and says so.
              await db.transaction(async () => {
                expect(db.inTransaction).toBe(true)
              })
              expect(db.inTransaction).toBe(true)
            })
            expect(db.inTransaction).toBe(false)
            await db
              .transaction(async () => {
                throw new Error('rolled back')
              })
              .catch(() => undefined)
            expect(db.inTransaction).toBe(false)
            // Work started inside a transaction that outlives it is no longer inside one.
            let go!: () => void
            const gone = new Promise<void>((resolve) => {
              go = resolve
            })
            let later: Promise<boolean> = Promise.resolve(true)
            await db.transaction(() => {
              later = gone.then(() => db.inTransaction)
              return Promise.resolve()
            })
            go()
            expect(await later).toBe(false)
          })
        })

        it('never shows another piece of work what a transaction has not committed', async () => {
          await withStore('transactions-isolated', async (store) => {
            const { db, repos } = store
            let release!: () => void
            let committed = false
            let seenBeforeCommit: boolean | 'waiting' = 'waiting'
            const writing = db.transaction(async () => {
              await repos.accounts.putAccount(account('INSIDE'))
              await new Promise<void>((resolve) => {
                release = resolve
              })
            })
            // Give the transaction time to write and reach the wait.
            await new Promise((resolve) => setTimeout(resolve, 150))
            const reading = repos.accounts
              .getAccount(account('INSIDE').account_id)
              .then((found) => {
                if (!committed) seenBeforeCommit = Boolean(found)
              })
            await new Promise((resolve) => setTimeout(resolve, 50))
            release()
            await writing
            committed = true
            await reading
            // A statement made during the transaction either waited or found nothing.
            expect(seenBeforeCommit).not.toBe(true)
            expect(await repos.accounts.getAccount(account('INSIDE').account_id)).toBeDefined()
          })
        })

        it('keeps everything a host wrote when the database is opened again', async () => {
          await withStore('persisted', async (store) => {
            await store.repos.accounts.putAccount(account('NICK'))
            await store.repos.spaceConfigs.put(config('team'))
            await store.repos.blobs.put('team', CONTENT, 'application/octet-stream')
          })
          await withStore(
            'persisted',
            async (store) => {
              expect(await store.repos.accounts.getAccount(NICK)).toEqual(account('NICK'))
              expect(await store.repos.spaceConfigs.get('team')).toEqual(config('team'))
              const [blob] = await store.repos.blobs.list('team')
              expect(digest((await store.repos.blobs.read('team', blob!.sha256))!)).toBe(
                blob!.sha256,
              )
            },
            { reuse: true },
          )
        })
      })
    },
  )
}
