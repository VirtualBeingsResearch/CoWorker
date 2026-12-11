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
  type AuditEntry,
  type CommentRecord,
  type DocCollection,
  type DocSuggestion,
  type DocUpdateRow,
  type DocumentRecord,
  type InboxItem,
  type Migration,
  type ObjectLink,
  type PlatformStore,
  type Proposal,
  type SearchTerms,
  type SpacePlatformConfig,
  type Thread,
  type ThreadAnchor,
  type WorkRun,
  type WorkRunStep,
} from '../src/storage/index.js'
import { searchTokens, tokenize } from '../src/tokenizer.js'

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

const document = (extra: Partial<DocumentRecord> = {}): DocumentRecord => ({
  doc_id: DOC_ID,
  space_id: 'team',
  collection_id: null,
  parent_doc_id: null,
  kind: 'page',
  title: 'im-proto 网络规范',
  version: 0,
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
            await repos.accounts.putAccount(account('NICK'))
            expect(
              await outcome(() => repos.accounts.putAccount(account('OTHER', { handle: 'nick' }))),
            ).toBe('invalid_params {"handle":"account_handle_taken"}')
            expect(await repos.accounts.getAccount(account('OTHER').account_id)).toBeUndefined()
            // Replacing the same account is not a second account.
            await repos.accounts.putAccount(account('NICK', { display_name: 'Renamed' }))
            expect(await repos.accounts.getAccount(NICK)).toMatchObject({ display_name: 'Renamed' })
            // A handle is not another one's case: the two differ as identifiers.
            await repos.accounts.putAccount(account('UPPER', { handle: 'Nick' }))
            expect(await repos.accounts.findAccountByHandle('nick', 'team-a.com')).toMatchObject({
              account_id: NICK,
            })
            expect(await repos.accounts.findAccountByHandle('Nick', 'team-a.com')).toMatchObject({
              account_id: account('UPPER').account_id,
            })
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
