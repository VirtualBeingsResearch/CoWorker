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
  type Migration,
  type PlatformStore,
  type SpacePlatformConfig,
} from '../src/storage/index.js'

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
              const actual = await target.columns(store, described.name)
              expect([...actual].sort(), described.name).toEqual(
                described.columns.map(({ name }) => name).sort(),
              )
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
