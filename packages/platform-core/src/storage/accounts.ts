/**
 * Accounts, the identities bound to them and the nodes they are mounted on,
 * in the platform's tables.
 *
 * What the database enforces is what the service checks first: one handle in
 * a domain, one `(issuer, subject)`, and one device for an account on a
 * node. A second writer that raced past the check is answered with the same
 * platform error rather than the database's own.
 */
import type {
  AccountDeviceRecord,
  AccountIdentityRecord,
  AccountRecord,
  HostRole,
} from '../account.js'
import type { AccountStore } from '../auth/accounts.js'
import { PlatformError } from '../errors.js'
import { cell, uniqueAs, type SqlDatabase, type SqlRow } from './sql.js'
import { column as c, table, type Statement } from './table.js'

export const ACCOUNTS = table(
  'accounts',
  [
    c.text('account_id'),
    c.text('handle'),
    c.text('home_domain'),
    c.text('home_platform_node_id'),
    c.text('kind'),
    c.text('display_name'),
    c.text('avatar_url'),
    c.text('status'),
    c.text('host_role'),
    c.text('merged_into_id'),
    c.time('created_at'),
    c.time('updated_at'),
  ],
  ['account_id'],
)

export const ACCOUNT_IDENTITIES = table(
  'account_identities',
  [
    c.text('identity_id'),
    c.text('account_id'),
    c.text('issuer'),
    c.text('subject'),
    c.text('credential_hash'),
    c.text('verified_email'),
    c.boolean('email_verified'),
    c.time('created_at'),
  ],
  ['identity_id'],
)

export const ACCOUNT_DEVICES = table(
  'account_devices',
  [
    c.text('device_id'),
    c.text('account_id'),
    c.text('im_node_id'),
    c.text('device_name'),
    c.text('device_kind'),
    c.text('ed25519_pub'),
    c.text('x25519_pub'),
    c.integer('enc_key_epoch'),
    c.text('enc_key_binding'),
    c.text('capabilities_json'),
    c.time('revoked_at'),
    c.time('last_seen_at'),
    c.time('created_at'),
  ],
  ['device_id'],
)

const accountOf = (row: SqlRow): AccountRecord => ({
  account_id: cell.text(row.account_id)!,
  handle: cell.text(row.handle)!,
  home_domain: cell.text(row.home_domain)!,
  home_platform_node_id: cell.text(row.home_platform_node_id)!,
  kind: cell.text(row.kind) as AccountRecord['kind'],
  display_name: cell.text(row.display_name)!,
  avatar_url: cell.text(row.avatar_url),
  status: cell.text(row.status) as AccountRecord['status'],
  host_role: (cell.text(row.host_role) ?? 'member') as HostRole,
  merged_into_id: cell.text(row.merged_into_id),
  created_at: cell.time(row.created_at)!,
  updated_at: cell.time(row.updated_at)!,
})

const identityOf = (row: SqlRow): AccountIdentityRecord => ({
  identity_id: cell.text(row.identity_id)!,
  account_id: cell.text(row.account_id)!,
  issuer: cell.text(row.issuer)!,
  subject: cell.text(row.subject)!,
  credential_hash: cell.text(row.credential_hash),
  verified_email: cell.text(row.verified_email),
  email_verified: cell.bool(row.email_verified),
  created_at: cell.time(row.created_at)!,
})

const deviceOf = (row: SqlRow): AccountDeviceRecord => ({
  device_id: cell.text(row.device_id)!,
  account_id: cell.text(row.account_id)!,
  im_node_id: cell.text(row.im_node_id)!,
  device_name: cell.text(row.device_name)!,
  device_kind: cell.text(row.device_kind) as AccountDeviceRecord['device_kind'],
  ed25519_pub: cell.text(row.ed25519_pub)!,
  x25519_pub: cell.text(row.x25519_pub)!,
  enc_key_epoch: cell.int(row.enc_key_epoch),
  enc_key_binding: cell.text(row.enc_key_binding)!,
  capabilities_json: cell.text(row.capabilities_json)!,
  revoked_at: cell.time(row.revoked_at),
  last_seen_at: cell.time(row.last_seen_at),
  created_at: cell.time(row.created_at)!,
})

export class SqlAccountStore implements AccountStore {
  constructor(private readonly db: SqlDatabase) {}

  private async one(statement: Statement): Promise<SqlRow | undefined> {
    return this.db.get(statement.sql, statement.params)
  }

  private async many(statement: Statement): Promise<SqlRow[]> {
    return this.db.all(statement.sql, statement.params)
  }

  async getAccount(accountId: string): Promise<AccountRecord | undefined> {
    const row = await this.one(ACCOUNTS.selectByKey({ account_id: accountId }))
    return row && accountOf(row)
  }

  async findAccountByHandle(
    handle: string,
    homeDomain: string,
  ): Promise<AccountRecord | undefined> {
    const row = await this.one(ACCOUNTS.selectByKey({ handle, home_domain: homeDomain }))
    return row && accountOf(row)
  }

  async countAccounts(): Promise<number> {
    const row = await this.db.get(`SELECT CAST(COUNT(*) AS INTEGER) AS n FROM ${ACCOUNTS.name}`)
    return Number(row?.n ?? 0)
  }

  async listAccountIds(homePlatformNodeId: string): Promise<string[]> {
    const rows = await this.many(
      ACCOUNTS.select(
        { home_platform_node_id: homePlatformNodeId, status: 'active' },
        { order: '"created_at", "account_id"' },
      ),
    )
    return rows.map((row) => String(row.account_id))
  }

  async putAccount(account: AccountRecord): Promise<void> {
    await uniqueAs(
      this.db,
      () => PlatformError.invalid('handle', 'account_handle_taken'),
      () => this.db.run(accountPut(account).sql, accountPut(account).params),
    )
  }

  async getIdentity(identityId: string): Promise<AccountIdentityRecord | undefined> {
    const row = await this.one(ACCOUNT_IDENTITIES.selectByKey({ identity_id: identityId }))
    return row && identityOf(row)
  }

  async findIdentity(issuer: string, subject: string): Promise<AccountIdentityRecord | undefined> {
    const row = await this.one(ACCOUNT_IDENTITIES.selectByKey({ issuer, subject }))
    return row && identityOf(row)
  }

  async putIdentity(identity: AccountIdentityRecord): Promise<void> {
    await uniqueAs(
      this.db,
      () => new PlatformError('oauth_identity_conflict'),
      () => this.db.run(identityPut(identity).sql, identityPut(identity).params),
    )
  }

  /** Every identity whose verified email is `email`. The service writes emails lowercased. */
  async findIdentitiesByEmail(email: string): Promise<AccountIdentityRecord[]> {
    const rows = await this.many(
      ACCOUNT_IDENTITIES.select(
        { verified_email: email },
        { order: '"created_at", "identity_id"' },
      ),
    )
    return rows.map(identityOf)
  }

  async listIdentities(accountId: string): Promise<AccountIdentityRecord[]> {
    const rows = await this.many(
      ACCOUNT_IDENTITIES.select(
        { account_id: accountId },
        { order: '"created_at", "identity_id"' },
      ),
    )
    return rows.map(identityOf)
  }

  async getDevice(deviceId: string): Promise<AccountDeviceRecord | undefined> {
    const row = await this.one(ACCOUNT_DEVICES.selectByKey({ device_id: deviceId }))
    return row && deviceOf(row)
  }

  async listDevices(accountId: string): Promise<AccountDeviceRecord[]> {
    const rows = await this.many(
      ACCOUNT_DEVICES.select({ account_id: accountId }, { order: '"created_at", "device_id"' }),
    )
    return rows.map(deviceOf)
  }

  async findDeviceByNode(
    accountId: string,
    imNodeId: string,
  ): Promise<AccountDeviceRecord | undefined> {
    const row = await this.one(
      ACCOUNT_DEVICES.selectByKey({ account_id: accountId, im_node_id: imNodeId }),
    )
    return row && deviceOf(row)
  }

  async putDevice(device: AccountDeviceRecord): Promise<void> {
    await uniqueAs(
      this.db,
      () => PlatformError.invalid('device', 'account_already_mounted_on_node'),
      () => this.db.run(devicePut(device).sql, devicePut(device).params),
    )
  }
}

const accountPut = (account: AccountRecord): Statement =>
  ACCOUNTS.upsert({
    account_id: account.account_id,
    handle: account.handle,
    home_domain: account.home_domain,
    home_platform_node_id: account.home_platform_node_id,
    kind: account.kind,
    display_name: account.display_name,
    avatar_url: account.avatar_url,
    status: account.status,
    host_role: account.host_role ?? 'member',
    merged_into_id: account.merged_into_id,
    created_at: account.created_at,
    updated_at: account.updated_at,
  })

const identityPut = (identity: AccountIdentityRecord): Statement =>
  ACCOUNT_IDENTITIES.upsert({
    identity_id: identity.identity_id,
    account_id: identity.account_id,
    issuer: identity.issuer,
    subject: identity.subject,
    credential_hash: identity.credential_hash,
    verified_email: identity.verified_email,
    email_verified: identity.email_verified ? 1 : 0,
    created_at: identity.created_at,
  })

const devicePut = (device: AccountDeviceRecord): Statement =>
  ACCOUNT_DEVICES.upsert({
    device_id: device.device_id,
    account_id: device.account_id,
    im_node_id: device.im_node_id,
    device_name: device.device_name,
    device_kind: device.device_kind,
    ed25519_pub: device.ed25519_pub,
    x25519_pub: device.x25519_pub,
    enc_key_epoch: device.enc_key_epoch,
    enc_key_binding: device.enc_key_binding,
    capabilities_json: device.capabilities_json,
    revoked_at: device.revoked_at,
    last_seen_at: device.last_seen_at,
    created_at: device.created_at,
  })
