import { describe, expect, it } from 'vitest'
import { AccountService, InMemoryAccountStore } from '../../src/auth/accounts.js'
import { type AccountRecord, accountHandle } from '../../src/account.js'
import { isPlatformError } from '../../src/errors.js'

const NODE_A = 'im_AAAAAAAAAAAA'
const NODE_B = 'im_BBBBBBBBBBBB'
const KEY = 'dGVzdC1lZDI1NTE5LXB1YmxpYy1rZXktMDAx'
const BINDING = 'dGVzdC1lZDI1NTE5LWtleS1iaW5kaW5nLTAwMQ'

const codeOf = async (run: () => Promise<unknown>) => {
  try {
    await run()
    return 'resolved'
  } catch (error) {
    return isPlatformError(error) ? error.code : 'not a platform error'
  }
}

describe('accounts', () => {
  it('names a local account after its own node, so two devices never clash (TC-AUTH-04)', async () => {
    const service = new AccountService(new InMemoryAccountStore())
    const onA = await service.createLocalAccount({ im_node_id: NODE_A, handle: 'nick' })
    const onB = await service.createLocalAccount({ im_node_id: NODE_B, handle: 'nick' })
    expect(accountHandle(onA)).toBe(`@nick@${NODE_A}.local`)
    expect(accountHandle(onB)).toBe(`@nick@${NODE_B}.local`)
    expect(onA.account_id).not.toBe(onB.account_id)
    expect(onA.home_platform_node_id).toBe(NODE_A)
    // The same handle in the same domain is taken.
    expect(
      await codeOf(() => service.createLocalAccount({ im_node_id: NODE_A, handle: 'nick' })),
    ).toBe('invalid_params')
  })

  it('rejects an account a handle or a node id does not fit', async () => {
    const service = new AccountService(new InMemoryAccountStore())
    expect(
      await codeOf(() => service.createLocalAccount({ im_node_id: 'not a node', handle: 'nick' })),
    ).toBe('invalid_params')
    expect(
      await codeOf(() => service.createLocalAccount({ im_node_id: NODE_A, handle: '-nick' })),
    ).toBe('invalid_params')
    expect(
      await codeOf(() =>
        service.createLocalAccount({ im_node_id: NODE_A, handle: 'nick', kind: 'robot' as never }),
      ),
    ).toBe('invalid_params')
  })

  it('never merges on a matching email: an unverified one is refused (TC-AUTH-03)', async () => {
    const service = new AccountService(new InMemoryAccountStore())
    const nick = await service.createAccount({
      handle: 'nick',
      home_domain: 'team-a.com',
      home_platform_node_id: NODE_A,
      kind: 'human',
      display_name: 'Nick',
    })
    await service.linkIdentity(nick.account_id, {
      issuer: 'https://sso.team-a.com',
      subject: 'u-1',
      verified_email: 'Nick@Team-A.com',
      email_verified: true,
    })

    const forged = {
      issuer: 'https://evil.example',
      subject: 'anyone',
      verified_email: 'nick@team-a.com',
      email_verified: false,
    }
    expect(await codeOf(() => service.loginWithExternalIdentity(forged))).toBe(
      'oauth_email_unverified_merge_blocked',
    )
    // Nothing was bound by the attempt.
    expect(await service.listIdentities(nick.account_id)).toHaveLength(1)
  })

  it('only asks for confirmation when the provider verified the matching email', async () => {
    const service = new AccountService(new InMemoryAccountStore())
    const nick = await service.createAccount({
      handle: 'nick',
      home_domain: 'team-a.com',
      home_platform_node_id: NODE_A,
      kind: 'human',
      display_name: 'Nick',
    })
    await service.linkIdentity(nick.account_id, {
      issuer: 'https://sso.team-a.com',
      subject: 'u-1',
      verified_email: 'nick@team-a.com',
      email_verified: true,
    })
    const github = {
      issuer: 'https://github.com',
      subject: '42',
      verified_email: 'nick@team-a.com',
      email_verified: true,
    }
    expect(await service.loginWithExternalIdentity(github)).toEqual({
      status: 'confirmation_required',
      account: nick,
    })
    // Still one login source: a matching email is not a login.
    expect(await service.listIdentities(nick.account_id)).toHaveLength(1)
  })

  it('binds a second login source to the account the user is signed in to (TC-AUTH-03)', async () => {
    const service = new AccountService(new InMemoryAccountStore())
    const nick = await service.createLocalAccount({ im_node_id: NODE_A, handle: 'nick' })
    const github = {
      issuer: 'https://github.com',
      subject: '42',
      verified_email: 'nick@team-a.com',
      email_verified: true,
    }
    await service.linkIdentity(nick.account_id, github)
    const identities = await service.listIdentities(nick.account_id)
    expect(
      identities.map((identity) => [identity.issuer, identity.subject, identity.account_id]),
    ).toEqual([['https://github.com', '42', nick.account_id]])
    // Signing in through the new source now reaches the same account.
    expect(await service.loginWithExternalIdentity(github)).toEqual({
      status: 'authenticated',
      account: nick,
    })
    // The email is kept lowercased, exactly as the provider verified it.
    expect(identities[0]).toMatchObject({ verified_email: 'nick@team-a.com', email_verified: true })
  })

  it('refuses to bind one login source to two accounts', async () => {
    const service = new AccountService(new InMemoryAccountStore())
    const one = await service.createLocalAccount({ im_node_id: NODE_A, handle: 'one' })
    const two = await service.createLocalAccount({ im_node_id: NODE_A, handle: 'two' })
    const github = { issuer: 'https://github.com', subject: '42' }
    await service.linkIdentity(one.account_id, github)
    expect(await codeOf(() => service.linkIdentity(two.account_id, github))).toBe(
      'oauth_identity_conflict',
    )
    expect(await service.listIdentities(two.account_id)).toEqual([])
  })

  it('says unregistered when nothing matches, and binds nothing', async () => {
    const service = new AccountService(new InMemoryAccountStore())
    expect(
      await service.loginWithExternalIdentity({ issuer: 'https://github.com', subject: '7' }),
    ).toEqual({ status: 'unregistered' })
    // A provider may put characters of its own in a subject; it is kept verbatim.
    const auth0 = {
      issuer: 'https://tenant.auth0.com',
      subject: 'auth0|abc',
      verified_email: 'a@b.co',
    }
    const nick = await service.createLocalAccount({ im_node_id: NODE_A, handle: 'nick' })
    await service.linkIdentity(nick.account_id, auth0)
    expect(await service.loginWithExternalIdentity(auth0)).toMatchObject({
      status: 'authenticated',
    })

    const other = await service.createLocalAccount({ im_node_id: NODE_B, handle: 'x' })
    expect(
      await codeOf(() =>
        service.linkIdentity(other.account_id, { issuer: 'has space', subject: '1' }),
      ),
    ).toBe('invalid_params')
  })

  it('merges a duplicate account and keeps every reference to it readable (TC-AUTH-03)', async () => {
    const store = new InMemoryAccountStore()
    const service = new AccountService(store)
    const kept = await service.createLocalAccount({ im_node_id: NODE_A, handle: 'nick' })
    const duplicate = await service.createAccount({
      handle: 'nick',
      home_domain: 'team-a.com',
      home_platform_node_id: NODE_A,
      kind: 'agent',
      display_name: 'Nick (copy)',
    })
    await service.linkIdentity(duplicate.account_id, {
      issuer: 'https://github.com',
      subject: '42',
    })

    expect(await service.mergeAccounts(duplicate.account_id, kept.account_id)).toEqual(kept)

    // The source row stays where it is, now pointing at the account that took it over.
    expect(await store.getAccount(duplicate.account_id)).toMatchObject({
      status: 'merged',
      merged_into_id: kept.account_id,
    })
    // A row that still names the old account resolves to the one that absorbed it.
    expect(await service.resolve(duplicate.account_id)).toEqual(kept)
    expect(await service.listIdentities(kept.account_id)).toHaveLength(1)
    expect(await service.listIdentities(duplicate.account_id)).toHaveLength(0)
    expect(
      await service.loginWithExternalIdentity({ issuer: 'https://github.com', subject: '42' }),
    ).toEqual({ status: 'authenticated', account: kept })
    // A merged account cannot be merged again, nor sign anything new.
    expect(
      await codeOf(() =>
        service.linkIdentity(duplicate.account_id, { issuer: 'https://x', subject: 'y' }),
      ),
    ).toBe('invalid_params')
    expect(await codeOf(() => service.mergeAccounts(duplicate.account_id, kept.account_id))).toBe(
      'invalid_params',
    )
    expect(await codeOf(() => service.mergeAccounts(kept.account_id, kept.account_id))).toBe(
      'invalid_params',
    )
  })

  it('mounts several accounts on one physical node and withdraws one alone (TC-AUTH-04)', async () => {
    const service = new AccountService(new InMemoryAccountStore())
    const work = await service.createAccount({
      handle: 'nick',
      home_domain: 'team-a.com',
      home_platform_node_id: NODE_A,
      kind: 'human',
      display_name: 'Nick',
    })
    const test = await service.createAccount({
      handle: 'nick-test',
      home_domain: 'team-a.com',
      home_platform_node_id: NODE_A,
      kind: 'agent',
      display_name: 'Nick Test',
    })
    const community = await service.createAccount({
      handle: 'nick',
      home_domain: 'server-b.org',
      home_platform_node_id: NODE_B,
      kind: 'human',
      display_name: 'Nick',
    })
    const device = (account: AccountRecord) =>
      service.registerDevice({
        account_id: account.account_id,
        im_node_id: NODE_A,
        device_name: 'This laptop',
        device_kind: 'dsh_desktop',
        ed25519_pub: KEY,
        x25519_pub: KEY,
        enc_key_binding: BINDING,
      })
    const dWork = await device(work)
    const dTest = await device(test)
    const dCommunity = await device(community)
    expect(new Set([dWork, dTest, dCommunity].map((d) => d.device_id)).size).toBe(3)
    // One account sits on a node at most once.
    expect(await codeOf(() => device(work))).toBe('invalid_params')

    const revoked = await service.revokeDevice(work.account_id, dWork.device_id)
    expect(revoked.revoked_at).not.toBeNull()
    expect(await service.liveDevice(dWork.device_id, work.account_id)).toBeUndefined()
    expect((await service.liveDevice(dTest.device_id, test.account_id))?.device_id).toBe(
      dTest.device_id,
    )
    expect((await service.liveDevice(dCommunity.device_id, community.account_id))?.device_id).toBe(
      dCommunity.device_id,
    )
    expect(await service.listDevices(work.account_id)).toHaveLength(1)
    expect(await codeOf(() => service.revokeDevice(test.account_id, dCommunity.device_id))).toBe(
      'not_found',
    )
  })

  it('checks what a device registers with', async () => {
    const service = new AccountService(new InMemoryAccountStore())
    const account = await service.createLocalAccount({ im_node_id: NODE_A, handle: 'nick' })
    const base = {
      account_id: account.account_id,
      im_node_id: NODE_A,
      device_name: 'Phone',
      device_kind: 'mobile' as const,
      ed25519_pub: KEY,
      x25519_pub: KEY,
      enc_key_binding: BINDING,
    }
    expect(
      await codeOf(() => service.registerDevice({ ...base, device_kind: 'toaster' as never })),
    ).toBe('invalid_params')
    expect(await codeOf(() => service.registerDevice({ ...base, ed25519_pub: 'short' }))).toBe(
      'invalid_params',
    )
    expect(await codeOf(() => service.registerDevice({ ...base, im_node_id: 'nope' }))).toBe(
      'invalid_params',
    )
    expect(
      await codeOf(() =>
        service.registerDevice({ ...base, account_id: 'acc_missing0000000000000000' }),
      ),
    ).toBe('not_found')
    expect(await service.registerDevice({ ...base, capabilities: { host: true } })).toMatchObject({
      capabilities_json: JSON.stringify({ host: true }),
      enc_key_epoch: 1,
      revoked_at: null,
    })
  })
})
