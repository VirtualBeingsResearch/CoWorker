/**
 * Accounts, the login identities bound to them, and the physical nodes they are
 * mounted on.
 *
 * A human and an agent account are the same record with a different `kind`.
 * Nothing here reads `kind` to grant or refuse anything.
 */
import { IM_NODE_ID_PATTERN } from '@virtualbeings/im-proto'
import {
  DEVICE_KINDS,
  DOMAIN_PATTERN,
  HANDLE_PATTERN,
  HOST_ROLES,
  LOCAL_DOMAIN,
  handleFromName,
  type AccountDeviceRecord,
  type AccountIdentityRecord,
  type AccountKind,
  type AccountRecord,
  type DeviceKind,
  type HostRole,
} from '../account.js'
import { isPlatformError, PlatformError } from '../errors.js'
import { newAccountId, newDeviceId, newIdentityId } from '../ids.js'
import {
  LOCAL_PASSWORD_ISSUER,
  dummyPasswordHash,
  hashPassword,
  verifyPassword,
} from './password.js'

export interface AccountStore {
  getAccount(accountId: string): Promise<AccountRecord | undefined>
  /** The account with a handle in a domain, or `undefined`. `(handle, home_domain)` is unique. */
  findAccountByHandle(handle: string, homeDomain: string): Promise<AccountRecord | undefined>
  /** How many accounts the host has, merged ones included. */
  countAccounts(): Promise<number>
  /** The active accounts a node is the platform of, oldest first. */
  listAccountIds(homePlatformNodeId: string): Promise<string[]>
  /** Inserts or replaces an account by id. */
  putAccount(account: AccountRecord): Promise<void>
  getIdentity(identityId: string): Promise<AccountIdentityRecord | undefined>
  findIdentity(issuer: string, subject: string): Promise<AccountIdentityRecord | undefined>
  putIdentity(identity: AccountIdentityRecord): Promise<void>
  /** Every identity whose verified email is `email`, lowercased. */
  findIdentitiesByEmail(email: string): Promise<AccountIdentityRecord[]>
  listIdentities(accountId: string): Promise<AccountIdentityRecord[]>
  getDevice(deviceId: string): Promise<AccountDeviceRecord | undefined>
  listDevices(accountId: string): Promise<AccountDeviceRecord[]>
  /** The device an account mounted on one physical node; at most one exists. */
  findDeviceByNode(accountId: string, imNodeId: string): Promise<AccountDeviceRecord | undefined>
  /** Inserts or replaces a device by id. */
  putDevice(device: AccountDeviceRecord): Promise<void>
}

export class InMemoryAccountStore implements AccountStore {
  private readonly accounts = new Map<string, AccountRecord>()
  private readonly identities = new Map<string, AccountIdentityRecord>()
  private readonly devices = new Map<string, AccountDeviceRecord>()

  async getAccount(accountId: string): Promise<AccountRecord | undefined> {
    return structuredClone(this.accounts.get(accountId))
  }
  async findAccountByHandle(
    handle: string,
    homeDomain: string,
  ): Promise<AccountRecord | undefined> {
    return structuredClone(
      [...this.accounts.values()].find(
        (account) => account.handle === handle && account.home_domain === homeDomain,
      ),
    )
  }
  async countAccounts(): Promise<number> {
    return this.accounts.size
  }
  async listAccountIds(homePlatformNodeId: string): Promise<string[]> {
    return [...this.accounts.values()]
      .filter(
        ({ home_platform_node_id, status }) =>
          home_platform_node_id === homePlatformNodeId && status === 'active',
      )
      .sort(
        (a, b) =>
          a.created_at.localeCompare(b.created_at) || a.account_id.localeCompare(b.account_id),
      )
      .map(({ account_id }) => account_id)
  }
  async putAccount(account: AccountRecord): Promise<void> {
    this.accounts.set(account.account_id, structuredClone(account))
  }
  async getIdentity(identityId: string): Promise<AccountIdentityRecord | undefined> {
    return structuredClone(this.identities.get(identityId))
  }
  async findIdentity(issuer: string, subject: string): Promise<AccountIdentityRecord | undefined> {
    return structuredClone(
      [...this.identities.values()].find(
        (identity) => identity.issuer === issuer && identity.subject === subject,
      ),
    )
  }
  async putIdentity(identity: AccountIdentityRecord): Promise<void> {
    this.identities.set(identity.identity_id, structuredClone(identity))
  }
  async findIdentitiesByEmail(email: string): Promise<AccountIdentityRecord[]> {
    return structuredClone(
      [...this.identities.values()].filter((identity) => identity.verified_email === email),
    )
  }
  async listIdentities(accountId: string): Promise<AccountIdentityRecord[]> {
    return structuredClone(
      [...this.identities.values()].filter((identity) => identity.account_id === accountId),
    )
  }
  async getDevice(deviceId: string): Promise<AccountDeviceRecord | undefined> {
    return structuredClone(this.devices.get(deviceId))
  }
  async listDevices(accountId: string): Promise<AccountDeviceRecord[]> {
    return structuredClone(
      [...this.devices.values()].filter((device) => device.account_id === accountId),
    )
  }
  async findDeviceByNode(
    accountId: string,
    imNodeId: string,
  ): Promise<AccountDeviceRecord | undefined> {
    return structuredClone(
      [...this.devices.values()].find(
        (device) => device.account_id === accountId && device.im_node_id === imNodeId,
      ),
    )
  }
  async putDevice(device: AccountDeviceRecord): Promise<void> {
    this.devices.set(device.device_id, structuredClone(device))
  }
}

export interface CreateAccountInput {
  handle: string
  home_domain: string
  home_platform_node_id: string
  kind: AccountKind
  display_name: string
  avatar_url?: string | null
  host_role?: HostRole
}

/** An identity an external provider just vouched for. */
export interface ExternalIdentity {
  issuer: string
  subject: string
  verified_email?: string | null
  email_verified?: boolean
}

export type ExternalLoginResult =
  /** The identity is bound to an account (or to one that was merged into it). */
  | { status: 'authenticated'; account: AccountRecord }
  /** Nothing matches: the caller decides whether to open an account. */
  | { status: 'unregistered' }
  /**
   * The provider verified an email that belongs to an account, but a matching
   * email is not a login. The caller confirms with the user and then binds the
   * identity with `linkIdentity`.
   */
  | { status: 'confirmation_required'; account: AccountRecord }

export interface RegisterDeviceInput {
  account_id: string
  im_node_id: string
  device_name: string
  device_kind: DeviceKind
  ed25519_pub: string
  x25519_pub: string
  enc_key_binding: string
  capabilities?: Record<string, unknown>
}

/** A merge may follow this many redirects before it is treated as a corrupt chain. */
const MAX_MERGE_HOPS = 10
/** An issuer: a URL, a URN or another provider identifier without whitespace. */
const ISSUER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/
/** A subject exactly as the provider states it: printable ASCII, no whitespace. */
const SUBJECT = /^[\x21-\x7e]{1,255}$/
/** A public key or key binding, as base64url or PEM: bounded so a stored value stays small. */
const KEY_MATERIAL = /^[A-Za-z0-9+/=_\-\s\r\n]{16,2048}$/
/** The handle of a person whose name gave none: their address is `@me@<node>.local`. */
const SOVEREIGN_HANDLE = 'me'
const emailOf = (email: string | null | undefined) => email?.trim().toLowerCase() || null

export class AccountService {
  constructor(
    private readonly store: AccountStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private requireKind(kind: unknown): AccountKind {
    if (kind !== 'human' && kind !== 'agent') throw PlatformError.invalid('kind', 'unknown_kind')
    return kind
  }

  private requireIdentity(identity: ExternalIdentity): void {
    if (!ISSUER.test(identity.issuer)) throw PlatformError.invalid('issuer', 'invalid_issuer')
    if (!SUBJECT.test(identity.subject)) throw PlatformError.invalid('subject', 'invalid_subject')
  }

  async createAccount(input: CreateAccountInput): Promise<AccountRecord> {
    if (!HANDLE_PATTERN.test(input.handle)) throw PlatformError.invalid('handle', 'invalid_handle')
    if (!DOMAIN_PATTERN.test(input.home_domain))
      throw PlatformError.invalid('home_domain', 'invalid_domain')
    if (!IM_NODE_ID_PATTERN.test(input.home_platform_node_id))
      throw PlatformError.invalid('home_platform_node_id', 'invalid_node_id')
    if (!input.display_name.trim()) throw PlatformError.invalid('display_name', 'required')
    if (await this.store.findAccountByHandle(input.handle, input.home_domain))
      throw PlatformError.invalid('handle', 'handle_taken')
    const hostRole: HostRole = input.host_role ?? 'member'
    if (!HOST_ROLES.includes(hostRole))
      throw PlatformError.invalid('host_role', 'invalid_host_role')
    const now = this.now().toISOString()
    const account: AccountRecord = {
      account_id: newAccountId(),
      handle: input.handle,
      home_domain: input.home_domain,
      home_platform_node_id: input.home_platform_node_id,
      kind: this.requireKind(input.kind),
      display_name: input.display_name.trim(),
      avatar_url: input.avatar_url ?? null,
      status: 'active',
      host_role: hostRole,
      merged_into_id: null,
      created_at: now,
      updated_at: now,
    }
    await this.store.putAccount(account)
    return account
  }

  /**
   * Opens the sovereign account of a device without a public domain. Its domain
   * is the device's own node id, so two devices that both pick `nick` never
   * collide when they meet or when a Space moves between them.
   */
  createLocalAccount(input: {
    im_node_id: string
    handle: string
    display_name?: string
    kind?: AccountKind
  }): Promise<AccountRecord> {
    if (!IM_NODE_ID_PATTERN.test(input.im_node_id))
      throw PlatformError.invalid('im_node_id', 'invalid_node_id')
    return this.createAccount({
      handle: input.handle,
      home_domain: LOCAL_DOMAIN(input.im_node_id),
      home_platform_node_id: input.im_node_id,
      kind: input.kind ?? 'human',
      display_name: input.display_name ?? input.handle,
    })
  }

  /**
   * Whether anyone has an account a node is the platform of. An agent's
   * account is made for it by its host, and nobody signs in to one.
   */
  async hasHumanAccount(imNodeId: string): Promise<boolean> {
    for (const accountId of await this.store.listAccountIds(imNodeId)) {
      if ((await this.store.getAccount(accountId))?.kind === 'human') return true
    }
    return false
  }

  /** Finds an account by `(handle, home_domain)`, or `undefined`. */
  findAccountByHandle(handle: string, homeDomain: string): Promise<AccountRecord | undefined> {
    return this.store.findAccountByHandle(handle, homeDomain)
  }

  /** Counts active accounts hosted on this node, split by total and human accounts. */
  async countNodeAccounts(imNodeId: string): Promise<{ total: number; human: number }> {
    const ids = await this.store.listAccountIds(imNodeId)
    let human = 0
    for (const accountId of ids) {
      if ((await this.store.getAccount(accountId))?.kind === 'human') human += 1
    }
    return { total: ids.length, human }
  }

  /** Sets or replaces the local password credential for an active account. */
  async setLocalPassword(accountId: string, password: string): Promise<AccountIdentityRecord> {
    const account = await this.requireActive(accountId)
    const credential_hash = await hashPassword(password)
    const existing = await this.store.findIdentity(LOCAL_PASSWORD_ISSUER, account.account_id)
    const record: AccountIdentityRecord = {
      identity_id: existing?.identity_id ?? newIdentityId(),
      account_id: account.account_id,
      issuer: LOCAL_PASSWORD_ISSUER,
      subject: account.account_id,
      credential_hash,
      verified_email: existing?.verified_email ?? null,
      email_verified: existing?.email_verified ?? false,
      created_at: existing?.created_at ?? this.now().toISOString(),
    }
    await this.store.putIdentity(record)
    return record
  }

  /** Whether an account currently has a local password configured. */
  async hasLocalPassword(accountId: string): Promise<boolean> {
    const identity = await this.store.findIdentity(LOCAL_PASSWORD_ISSUER, accountId)
    return Boolean(identity?.credential_hash)
  }

  /**
   * Verifies a local password for a handle (accepting `alice`, `@alice`, or `@alice@domain`).
   * Always runs scrypt even when the account does not exist so timing does not leak existence.
   */
  async verifyLocalPassword(
    handleOrAddress: string,
    homeDomain: string,
    password: string,
  ): Promise<AccountRecord | null> {
    const raw = handleOrAddress.trim().toLowerCase().replace(/^@/, '')
    let handle = raw
    let domain = homeDomain
    const at = raw.indexOf('@')
    if (at >= 0) {
      handle = raw.slice(0, at)
      const specified = raw.slice(at + 1)
      if (specified && specified.toLowerCase() !== homeDomain.toLowerCase()) {
        await verifyPassword(password, await dummyPasswordHash())
        return null
      }
      domain = homeDomain
    }
    const account = HANDLE_PATTERN.test(handle)
      ? await this.store.findAccountByHandle(handle, domain)
      : undefined
    if (!account || account.status !== 'active' || account.kind !== 'human') {
      await verifyPassword(password, await dummyPasswordHash())
      return null
    }
    const identity = await this.store.findIdentity(LOCAL_PASSWORD_ISSUER, account.account_id)
    if (!identity?.credential_hash) {
      await verifyPassword(password, await dummyPasswordHash())
      return null
    }
    const ok = await verifyPassword(password, identity.credential_hash)
    return ok ? account : null
  }

  /** Updates an account's host-level governance role. */
  async setHostRole(accountId: string, role: HostRole): Promise<AccountRecord> {
    if (!HOST_ROLES.includes(role)) throw PlatformError.invalid('host_role', 'invalid_host_role')
    const account = await this.requireActive(accountId)
    if ((account.host_role ?? 'member') === role) return account
    const updated: AccountRecord = {
      ...account,
      host_role: role,
      updated_at: this.now().toISOString(),
    }
    await this.store.putAccount(updated)
    return updated
  }

  /**
   * The account a node knows a handle by, opened the first time it is asked
   * for. It is for an account a host makes for someone it is itself — its
   * agent, the person at the device — so that the same account is found on
   * every start and is never opened twice.
   */
  async localAccount(input: {
    im_node_id: string
    handle: string
    display_name?: string
    kind?: AccountKind
  }): Promise<AccountRecord> {
    const kind = input.kind ?? 'human'
    const known = await this.store.findAccountByHandle(input.handle, LOCAL_DOMAIN(input.im_node_id))
    if (known && known.status === 'active' && known.kind === kind) return known
    // A handle held by somebody of another kind is theirs: an agent is never handed a person's account.
    if (known) throw PlatformError.invalid('handle', 'handle_taken')
    return this.createLocalAccount(input)
  }

  /**
   * The account of the person at a device whose node has no public domain:
   * the one human account the node is the platform of, opened the first time
   * it is asked for. Its handle is given from a name when nobody chose one,
   * and its address — `@<handle>@<node>.local` — names nobody on any other
   * device (TC-AUTH-04). Asked for again, it is the same account, under the
   * name it is asked for today.
   */
  async sovereignAccount(input: {
    im_node_id: string
    display_name: string
  }): Promise<AccountRecord> {
    for (const accountId of await this.store.listAccountIds(input.im_node_id)) {
      const known = await this.store.getAccount(accountId)
      if (known?.kind === 'human') return this.renameAccount(known.account_id, input.display_name)
    }
    const opened = { im_node_id: input.im_node_id, display_name: input.display_name }
    try {
      return await this.createLocalAccount({
        ...opened,
        handle: handleFromName(input.display_name, SOVEREIGN_HANDLE),
      })
    } catch (error) {
      // The name gave a handle that an agent on this node already has: the person is not named after it.
      if (!isPlatformError(error) || error.code !== 'invalid_params') throw error
      return this.createLocalAccount({ ...opened, handle: SOVEREIGN_HANDLE })
    }
  }

  /**
   * Names an account as the host it is of names itself — a CoWorker that was
   * renamed — so that it is the same account in every Space under its name of
   * today. Nothing else about it changes, and an account that is gone is not
   * brought back. The account is returned as it is named now.
   */
  async renameAccount(accountId: string, displayName: string): Promise<AccountRecord> {
    const account = await this.store.getAccount(accountId)
    if (!account || account.status !== 'active') throw new PlatformError('not_found')
    const name = displayName.trim()
    if (!name || name === account.display_name) return account
    const named: AccountRecord = {
      ...account,
      display_name: name,
      updated_at: this.now().toISOString(),
    }
    await this.store.putAccount(named)
    return named
  }

  /** The account an id names today, following the trail of any merges into it. */
  async resolve(accountId: string): Promise<AccountRecord> {
    let account = await this.store.getAccount(accountId)
    for (let hop = 0; account?.status === 'merged'; hop += 1) {
      if (hop >= MAX_MERGE_HOPS || !account.merged_into_id)
        throw new PlatformError('internal_error', {
          message: 'The merge trail of an account does not end',
        })
      account = await this.store.getAccount(account.merged_into_id)
    }
    if (!account) throw new PlatformError('not_found')
    return account
  }

  private async requireActive(accountId: string): Promise<AccountRecord> {
    const account = await this.store.getAccount(accountId)
    if (!account) throw new PlatformError('not_found')
    if (account.status === 'merged') throw PlatformError.invalid('account_id', 'account_merged')
    if (account.status === 'suspended') throw new PlatformError('auth_token_family_revoked')
    return account
  }

  /**
   * Binds one more login identity to an account. The caller is already logged
   * in to it, which is the consent this needs: nothing is bound because an
   * email happens to match.
   */
  async linkIdentity(
    accountId: string,
    identity: ExternalIdentity,
    credentialHash: string | null = null,
  ): Promise<AccountIdentityRecord> {
    const account = await this.requireActive(accountId)
    this.requireIdentity(identity)
    const bound = await this.store.findIdentity(identity.issuer, identity.subject)
    if (bound) throw new PlatformError('oauth_identity_conflict')
    const record: AccountIdentityRecord = {
      identity_id: newIdentityId(),
      account_id: account.account_id,
      issuer: identity.issuer,
      subject: identity.subject,
      credential_hash: credentialHash,
      verified_email: emailOf(identity.verified_email),
      email_verified: identity.email_verified === true,
      created_at: this.now().toISOString(),
    }
    await this.store.putIdentity(record)
    return record
  }

  /**
   * Matches an external login to an account. A shared email never merges two
   * accounts by itself: an unverified one is refused outright, and a verified
   * one only asks the caller to confirm with the user.
   */
  async loginWithExternalIdentity(login: ExternalIdentity): Promise<ExternalLoginResult> {
    this.requireIdentity(login)
    const bound = await this.store.findIdentity(login.issuer, login.subject)
    if (bound) {
      const account = await this.resolve(bound.account_id)
      if (account.status !== 'active') throw new PlatformError('auth_token_family_revoked')
      return { status: 'authenticated', account }
    }

    const email = emailOf(login.verified_email)
    const sameEmail = email ? await this.store.findIdentitiesByEmail(email) : []
    if (sameEmail.length > 0) {
      if (login.email_verified !== true)
        throw new PlatformError('oauth_email_unverified_merge_blocked')
      return {
        status: 'confirmation_required',
        account: await this.resolve(sameEmail[0]!.account_id),
      }
    }
    return { status: 'unregistered' }
  }

  /**
   * Merges a duplicate account into another one. Rows that name the source keep
   * naming it: `resolve` now answers with the target. The identities move, and
   * so does a device unless the target already has one on the same node.
   */
  async mergeAccounts(sourceAccountId: string, targetAccountId: string): Promise<AccountRecord> {
    if (sourceAccountId === targetAccountId)
      throw PlatformError.invalid('target_account_id', 'same_account')
    const source = await this.store.getAccount(sourceAccountId)
    if (!source) throw new PlatformError('not_found')
    if (source.status === 'merged')
      throw PlatformError.invalid('source_account_id', 'account_merged')
    const target = await this.resolve(targetAccountId)
    if (target.status !== 'active') throw PlatformError.invalid('target_account_id', 'not_active')

    const now = this.now().toISOString()
    await this.store.putAccount({
      ...source,
      status: 'merged',
      merged_into_id: target.account_id,
      updated_at: now,
    })
    for (const identity of await this.store.listIdentities(source.account_id))
      await this.store.putIdentity({ ...identity, account_id: target.account_id })
    for (const device of await this.store.listDevices(source.account_id)) {
      const taken = await this.store.findDeviceByNode(target.account_id, device.im_node_id)
      await this.store.putDevice(
        taken
          ? { ...device, revoked_at: device.revoked_at ?? now }
          : { ...device, account_id: target.account_id },
      )
    }
    return target
  }

  /**
   * Mounts an account on a physical node. One node carries each account at most
   * once, and carries any number of accounts on the same `im_node_id`.
   */
  async registerDevice(input: RegisterDeviceInput): Promise<AccountDeviceRecord> {
    const account = await this.requireActive(input.account_id)
    if (!IM_NODE_ID_PATTERN.test(input.im_node_id))
      throw PlatformError.invalid('im_node_id', 'invalid_node_id')
    if (!DEVICE_KINDS.includes(input.device_kind))
      throw PlatformError.invalid('device_kind', 'unknown_device_kind')
    if (!input.device_name.trim()) throw PlatformError.invalid('device_name', 'required')
    for (const field of ['ed25519_pub', 'x25519_pub', 'enc_key_binding'] as const)
      if (!KEY_MATERIAL.test(input[field])) throw PlatformError.invalid(field, 'invalid_key')
    if (await this.store.findDeviceByNode(account.account_id, input.im_node_id))
      throw PlatformError.invalid('im_node_id', 'already_registered')
    const device: AccountDeviceRecord = {
      device_id: newDeviceId(),
      account_id: account.account_id,
      im_node_id: input.im_node_id,
      device_name: input.device_name.trim(),
      device_kind: input.device_kind,
      ed25519_pub: input.ed25519_pub,
      x25519_pub: input.x25519_pub,
      enc_key_epoch: 1,
      enc_key_binding: input.enc_key_binding,
      capabilities_json: JSON.stringify(input.capabilities ?? {}),
      revoked_at: null,
      last_seen_at: null,
      created_at: this.now().toISOString(),
    }
    await this.store.putDevice(device)
    return device
  }

  /** Withdraws one device. Other accounts mounted on the same node keep theirs. */
  async revokeDevice(accountId: string, deviceId: string): Promise<AccountDeviceRecord> {
    const device = await this.store.getDevice(deviceId)
    if (!device || device.account_id !== accountId) throw new PlatformError('not_found')
    if (device.revoked_at) return device
    const revoked = { ...device, revoked_at: this.now().toISOString() }
    await this.store.putDevice(revoked)
    return revoked
  }

  /** The device a token names, if it is still mounted on the account the token was issued for. */
  async liveDevice(deviceId: string, accountId: string): Promise<AccountDeviceRecord | undefined> {
    const device = await this.store.getDevice(deviceId)
    return device && device.account_id === accountId && !device.revoked_at ? device : undefined
  }

  listDevices(accountId: string): Promise<AccountDeviceRecord[]> {
    return this.store.listDevices(accountId)
  }

  listIdentities(accountId: string): Promise<AccountIdentityRecord[]> {
    return this.store.listIdentities(accountId)
  }

  /** How many accounts the host has. */
  countAccounts(): Promise<number> {
    return this.store.countAccounts()
  }

  /** The active accounts a node is the platform of, oldest first. */
  listAccountIds(homePlatformNodeId: string): Promise<string[]> {
    return this.store.listAccountIds(homePlatformNodeId)
  }
}
