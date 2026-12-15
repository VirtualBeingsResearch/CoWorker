/**
 * The HTTP surface under `/platform`: what anyone may ask, what only a
 * signed-in account may, and that every answer has the one shape.
 */
import { generateKeyPairSync, randomBytes, sign, type JsonWebKey } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SpaceSnapshot } from '../../src/permission/index.js'
import { deviceProofMessage } from '../../src/host/identity.js'
import { firstSpace } from '../modules/harness.js'
import {
  AGENT2,
  CORE_ROOM,
  NICK,
  NODE,
  OTHER,
  OUTSIDER,
  SPACE,
  actor,
  field,
  listOf,
  openHost,
  recordOf,
  type HostHarness,
} from './harness.js'

let h: HostHarness
let owner: string
beforeEach(async () => {
  h = await openHost()
  owner = await h.token(NICK)
})
afterEach(async () => {
  await h.close()
})

const token = (who = OTHER, scope?: string) => h.token(who, scope)
const V1 = '/platform/v1'
/** The envelope an answer failed with. */
const errorOf = (answer: { body: unknown }) => recordOf(recordOf(answer.body)['error'])
const codeOf = async (answer: Promise<{ body: unknown }>): Promise<unknown> =>
  errorOf(await answer)['code']
const enabled = async (modules?: string[]) =>
  h.call('POST', `${V1}/spaces/${SPACE}/enable-platform`, {
    token: owner,
    body: modules ? { modules } : {},
  })
const page = (title: string) =>
  h.platform.modules.doc.docs.create(actor(NICK), {
    space_id: SPACE,
    title,
    markdown: `${title} body.`,
  })

describe('asked by anyone', () => {
  it('is asked whether it is healthy, and says so without a token', async () => {
    const health = await h.call('GET', '/platform/health')
    expect(health.status).toBe(200)
    expect(health.body).toEqual({ status: 'ok', storage: { dialect: 'sqlite' } })
    // Every answer says which request it answers.
    expect(health.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/)
    expect(health.headers.get('cache-control')).toBeNull()
  })

  it('says it is not ready when its store does not answer', async () => {
    const broken = await openHost({ ready: async () => Promise.reject(new Error('disk gone')) })
    try {
      const health = await broken.call('GET', '/platform/health')
      expect(health.status).toBe(503)
      // What is wrong is the host's to read in its own log.
      expect(health.body).toEqual({ status: 'unavailable' })
    } finally {
      await broken.close()
    }
  })

  it('says what it can do before anyone is signed in', async () => {
    const answer = await h.call('GET', `${V1}/host/capabilities`)
    expect(answer.status).toBe(200)
    const capabilities = recordOf(recordOf(answer.body)['capabilities'])
    expect(capabilities['kind']).toBe('desktop')
    expect(capabilities['storage']).toEqual({ dialect: 'sqlite', blob: 'local' })
    expect(capabilities['limits']).toMatchObject({ maxFileBytes: 1024 * 1024 * 100 })
    expect(capabilities['oauth_issuer']).toBeNull()
  })

  it('keeps the request id a client sent, and gives one to a client that sent none usable', async () => {
    const kept = await h.fetch('GET', '/platform/health', {
      headers: { 'x-request-id': 'req-7f3a' },
    })
    expect(kept.headers.get('x-request-id')).toBe('req-7f3a')
    const odd = await h.fetch('GET', '/platform/health', {
      headers: { 'x-request-id': 'not an id' },
    })
    expect(odd.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/)
    // The same one, when a request passes through more than one router.
    const cards = await h.fetch('POST', `${V1}/objects/resolve-cards`, {
      token: owner,
      body: { uris: [CORE_ROOM] },
      headers: { 'x-request-id': 'req-9b1c' },
    })
    expect(cards.headers.get('x-request-id')).toBe('req-9b1c')
  })

  it('takes a report from another system without a token, as its signature is what vouches for it', async () => {
    const answer = await h.call('POST', `${V1}/webhooks/github/${SPACE}`, {
      body: { action: 'opened' },
      headers: { 'x-hub-signature-256': 'sha256=00' },
    })
    // No endpoint is registered: the report is refused for that, and not for a missing token.
    expect(answer.status).toBe(404)
    expect(errorOf(answer)['code']).toBe('not_found')
  })
})

describe('signed in', () => {
  it('is refused without a token, with a token that is nobody’s, and with one that is not for what it asks', async () => {
    const none = await h.call('GET', `${V1}/me`)
    expect(none.status).toBe(401)
    expect(none.body).toEqual({ error: { code: 'unauthorized', message: expect.any(String) } })
    expect(await codeOf(h.call('GET', `${V1}/me`, { token: 'not.a.token.for.anyone' }))).toBe(
      'unauthorized',
    )
    // A token issued for reading may read, and not change anything.
    const reading = await token(OTHER, 'platform:read')
    expect((await h.call('GET', `${V1}/me`, { token: reading })).status).toBe(200)
    // Read-only token must work on POST /v1/objects/resolve-cards and read-only POST /v1/actions.
    expect(
      (
        await h.call('POST', `${V1}/objects/resolve-cards`, {
          token: reading,
          body: { uris: [CORE_ROOM] },
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await h.call('POST', `${V1}/actions`, {
          token: reading,
          body: { target: `space:${SPACE}`, action: 'space.info' },
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await h.call('POST', `${V1}/actions`, {
          token: reading,
          body: { target: `space:${SPACE}`, action: 'help' },
        })
      ).status,
    ).toBe(200)
    // Write actions over POST /v1/actions still require platform:write.
    expect(
      (
        await h.call('POST', `${V1}/actions`, {
          token: reading,
          body: {
            target: `space:${SPACE}`,
            action: 'space.doc.create',
            input: { title: 'No write' },
          },
        })
      ).status,
    ).toBe(403)
    const write = await h.call('POST', `${V1}/inbox/read`, { token: reading, body: {} })
    expect(write.status).toBe(403)
    expect(errorOf(write)).toMatchObject({ code: 'permission_denied' })
    const writing = await token(OTHER, 'platform:write')
    expect((await h.call('GET', `${V1}/me`, { token: writing })).status).toBe(403)
    // A token is good while the account it names is in good standing, and no longer.
    const suspended = await h.token(OUTSIDER)
    expect((await h.call('GET', `${V1}/me`, { token: suspended })).status).toBe(200)
    await h.store.repos.accounts.putAccount({ ...OUTSIDER, status: 'suspended' })
    expect(errorOf(await h.call('GET', `${V1}/me`, { token: suspended }))).toMatchObject({
      code: 'auth_token_family_revoked',
    })
    expect(h.failures).toEqual([])
  })

  it('says who the account is, where it is, and what it holds — and not how anything was proved', async () => {
    await enabled()
    await h.platform.accounts.linkIdentity(
      NICK.account_id,
      { issuer: 'https://idp.example.test', subject: 'sub-1' },
      'a-hash-nobody-reads',
    )
    const me = await h.call('GET', `${V1}/me`, { token: owner })
    expect(me.status).toBe(200)
    expect(me.headers.get('cache-control')).toBe('no-store')
    const body = recordOf(me.body)
    expect(field(recordOf(body['account']), 'account_id')).toBe(NICK.account_id)
    expect(listOf(body['identities'])).toEqual([
      {
        identity_id: expect.stringMatching(/^idn_/),
        issuer: 'https://idp.example.test',
        subject: 'sub-1',
        verified_email: null,
        email_verified: false,
        created_at: expect.any(String),
      },
    ])
    expect(listOf(body['spaces'])).toEqual([
      {
        uri: `space:${SPACE}`,
        space_id: SPACE,
        name: 'Core Engineering Space',
        host_node_id: 'im_9xK2mPqR7vLw',
        host_domain: 'im_9xK2mPqR7vLw.local',
        role: 'owner',
        enabled_modules: ['im', 'doc', 'work', 'drive'],
      },
    ])
    // Another account sees itself and not the first.
    const theirs = recordOf((await h.call('GET', `${V1}/me`, { token: await token() })).body)
    expect(field(recordOf(theirs['account']), 'account_id')).toBe(OTHER.account_id)
    expect(field(listOf(theirs['spaces'])[0], 'role')).toBe('member')
    expect(theirs['identities']).toEqual([])
  })

  it('mounts a device only on proof that whoever names its key holds it', async () => {
    const keys = generateKeyPairSync('ed25519')
    const ed25519_pub = (keys.publicKey.export({ format: 'jwk' }) as JsonWebKey)['x']!
    const x25519_pub = (
      generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }) as JsonWebKey
    )['x']!
    const enc_key_binding = randomBytes(24).toString('base64url')
    const named = {
      account_id: OTHER.account_id,
      im_node_id: 'im_9xK2mPqR7vLA',
      ed25519_pub,
      x25519_pub,
      enc_key_binding,
    }
    const proof = sign(null, deviceProofMessage(named), keys.privateKey).toString('base64url')
    const register = async (body: Record<string, unknown>) =>
      h.call('POST', `${V1}/me/devices/register`, { token: await token(), body })

    const mounted = await register({
      im_node_id: 'im_9xK2mPqR7vLA',
      device_name: 'This laptop',
      device_kind: 'dsh_desktop',
      ed25519_pub,
      x25519_pub,
      enc_key_binding,
      proof,
    })
    expect(mounted.status).toBe(200)
    const device = recordOf(recordOf(mounted.body)['device'])
    expect(device).toMatchObject({
      account_id: OTHER.account_id,
      im_node_id: 'im_9xK2mPqR7vLA',
      revoked_at: null,
    })
    // The same account is not mounted twice on one node.
    expect(
      (
        await register({
          im_node_id: 'im_9xK2mPqR7vLA',
          device_name: 'x',
          device_kind: 'web',
          ed25519_pub,
          x25519_pub,
          enc_key_binding,
          proof,
        })
      ).status,
    ).toBe(400)

    // A proof that is not the key's, or a key that is not a key, is refused.
    expect(
      (
        await register({
          im_node_id: 'im_9xK2mPqR7vLB',
          device_name: 'x',
          device_kind: 'web',
          ed25519_pub,
          x25519_pub,
          enc_key_binding,
          proof: randomBytes(64).toString('base64url'),
        })
      ).status,
    ).toBe(401)
    const forged = await register({
      im_node_id: 'im_9xK2mPqR7vLB',
      device_name: 'x',
      device_kind: 'web',
      // Signed for another account: the proof says who it is for.
      ed25519_pub,
      x25519_pub,
      enc_key_binding,
      proof: sign(
        null,
        deviceProofMessage({ ...named, account_id: NICK.account_id }),
        keys.privateKey,
      ).toString('base64url'),
    })
    expect(forged.status).toBe(401)
    expect(
      (
        await register({
          im_node_id: 'im_9xK2mPqR7vLB',
          device_name: 'x',
          device_kind: 'web',
          ed25519_pub: 'AAAA',
          x25519_pub,
          enc_key_binding,
          proof,
        })
      ).status,
    ).toBe(400)

    // A token issued for the device is good until the device is revoked.
    const forDevice = (
      await h.platform.localJwt!.issueAccessToken(OTHER, { device_id: String(device['device_id']) })
    ).access_token
    expect((await h.call('GET', `${V1}/me`, { token: forDevice })).status).toBe(200)
    const revoked = await h.call('POST', `${V1}/me/devices/${String(device['device_id'])}/revoke`, {
      token: await token(),
      body: {},
    })
    expect(field(recordOf(revoked.body), 'device')).toMatchObject({
      revoked_at: expect.any(String),
    })
    expect(errorOf(await h.call('GET', `${V1}/me`, { token: forDevice }))).toMatchObject({
      code: 'auth_token_family_revoked',
    })
    // Another account cannot revoke it either.
    expect(
      (
        await h.call('POST', `${V1}/me/devices/${String(device['device_id'])}/revoke`, {
          token: owner,
          body: {},
        })
      ).status,
    ).toBe(404)
  })

  it('merges another account in only on that account’s own token', async () => {
    const duplicate = await h.token(OUTSIDER)
    const refused = await h.call('POST', `${V1}/me/merge`, {
      token: await token(),
      body: { account_token: 'nope' },
    })
    expect(refused.status).toBe(401)
    // Knowing an account's id proves nothing.
    expect(
      (
        await h.call('POST', `${V1}/me/merge`, {
          token: await token(),
          body: { account_id: OUTSIDER.account_id },
        })
      ).status,
    ).toBe(400)
    const merged = await h.call('POST', `${V1}/me/merge`, {
      token: await token(),
      body: { account_token: duplicate },
    })
    expect(merged.status).toBe(200)
    expect(recordOf(merged.body)).toMatchObject({
      merged_account_id: OUTSIDER.account_id,
      account: { account_id: OTHER.account_id, status: 'active' },
    })
    // The other account's token now says who it was merged into.
    const after = recordOf((await h.call('GET', `${V1}/me`, { token: duplicate })).body)
    expect(field(recordOf(after['account']), 'account_id')).toBe(OTHER.account_id)
  })

  it('keeps a merged account’s device token valid after mergeAccounts moves the device', async () => {
    const dev = await h.platform.accounts.registerDevice({
      account_id: OUTSIDER.account_id,
      im_node_id: 'im_9xK2mPqR7vLM',
      device_name: 'Old laptop',
      device_kind: 'dsh_desktop',
      ed25519_pub: 'A'.repeat(43),
      x25519_pub: 'B'.repeat(43),
      enc_key_binding: 'C'.repeat(32),
    })
    const deviceToken = (
      await h.platform.localJwt!.issueAccessToken(OUTSIDER, { device_id: dev.device_id })
    ).access_token
    const merged = await h.call('POST', `${V1}/me/merge`, {
      token: await token(),
      body: { account_token: deviceToken },
    })
    expect(merged.status).toBe(200)
    // Device moved to OTHER; existing JWT carrying sub=OUTSIDER + device_id must still authenticate as OTHER.
    const me = await h.call('GET', `${V1}/me`, { token: deviceToken })
    expect(me.status).toBe(200)
    expect(field(recordOf(recordOf(me.body)['account']), 'account_id')).toBe(OTHER.account_id)
  })

  it('refuses PUT /v1/drive/:spaceId/:nodeId/versions with a mismatched spaceId before writing anything', async () => {
    await enabled()
    const uploaded = await h.platform.modules.drive.drive.upload(actor(NICK), {
      space_id: SPACE,
      name: 'spec.txt',
      data: new TextEncoder().encode('v1'),
    })
    const wrong = await h.fetch('PUT', `${V1}/drive/wrong_space/${uploaded.node_id}/versions`, {
      token: owner,
      body: new TextEncoder().encode('v2-should-not-write'),
      headers: { 'content-type': 'text/plain' },
    })
    expect(wrong.status).toBe(404)
    expect((await h.store.repos.drive.getNode(uploaded.node_id))?.version).toBe(1)
    expect(await h.store.repos.drive.listVersions(uploaded.node_id)).toHaveLength(1)
  })

  it('turns the platform on for a Space by whoever administers it, once', async () => {
    const enable = (who: string, space = SPACE, body: Record<string, unknown> = {}) =>
      h.call('POST', `${V1}/spaces/${space}/enable-platform`, { token: who, body })
    expect((await enable(await token(OTHER))).status).toBe(403)
    expect((await enable(await h.token(OUTSIDER))).status).toBe(404)
    expect((await enable(owner, 'nowhere')).status).toBe(404)
    expect((await enable(owner, SPACE, { modules: ['nope'] })).status).toBe(400)

    const on = await enable(owner, SPACE, { modules: ['doc'] })
    expect(on.status).toBe(200)
    const config = recordOf(recordOf(on.body)['config'])
    expect(recordOf(on.body)['enabled']).toBe(true)
    expect(config).toMatchObject({ space_id: SPACE, host_domain: 'im_9xK2mPqR7vLw.local' })
    // A Space is first a chat: the chat is on whatever else is asked for.
    expect(JSON.parse(String(config['enabled_modules_json']))).toEqual(['im', 'doc'])
    // Already on: nothing is written a second time, and what is there is said.
    const again = await enable(owner, SPACE, { modules: ['work'] })
    expect(recordOf(again.body)['enabled']).toBe(false)
    expect(recordOf(again.body)['config']).toEqual(config)
    expect(await h.platform.kernel.repos.spaceConfigs.get(SPACE)).toEqual(config)
    // The owner's own reading of itself now says what the Space has on.
    const me = recordOf((await h.call('GET', `${V1}/me`, { token: owner })).body)
    expect(field(listOf(me['spaces'])[0], 'enabled_modules')).toEqual(['im', 'doc'])
  })

  it('answers a page of a Space, a preview by Tags, and grants, as actions do', async () => {
    await enabled()
    const tree = await h.call('GET', `${V1}/spaces/${SPACE}/tree`, { token: await token() })
    expect(tree.status).toBe(200)
    expect(
      listOf(recordOf(tree.body)['rooms'])
        .map(({ name }) => name)
        .sort(),
    ).toEqual(['core', 'general'])
    const preview = await h.call('GET', `${V1}/spaces/${SPACE}/preview?tag_ids=tag_core`, {
      token: owner,
    })
    expect(listOf(recordOf(preview.body)['entries']).length).toBeGreaterThan(0)
    expect(
      (
        await h.call('GET', `${V1}/spaces/${SPACE}/preview?tag_ids=tag_core`, {
          token: await token(),
        })
      ).status,
    ).toBe(403)

    const made = await page('Spec')
    const uri = `obj:doc:${SPACE}:${made.doc_id}`
    const grant = await h.call('POST', `${V1}/spaces/${SPACE}/grants`, {
      token: owner,
      body: {
        object_uri: uri,
        principal_type: 'tag',
        principal_id: 'tag_docs',
        permission: 'comment',
      },
    })
    expect(grant.status).toBe(200)
    expect(field(recordOf(grant.body), 'permission')).toBe('comment')
    const listed = await h.call(
      'GET',
      `${V1}/spaces/${SPACE}/grants?object_uri=${encodeURIComponent(uri)}`,
      {
        token: owner,
      },
    )
    expect(listOf(recordOf(listed.body)['grants'])).toHaveLength(1)
    expect(
      (await h.call('GET', `${V1}/spaces/${SPACE}/grants`, { token: await token() })).status,
    ).toBe(403)
  })

  it('reads an object as its module reads it, with the version it was read at', async () => {
    await enabled()
    const made = await page('Spec')
    const uri = `obj:doc:${SPACE}:${made.doc_id}`
    const answer = await h.call(
      'GET',
      `${V1}/objects/projection?uri=${encodeURIComponent(`${uri}?via=team-a.com`)}&include=comments&limit=5`,
      { token: await token() },
    )
    expect(answer.status).toBe(200)
    expect(answer.headers.get('etag')).toMatch(/^"v1:/)
    const projection = recordOf(answer.body)
    expect(projection).toMatchObject({
      object_uri: uri,
      module: 'doc',
      version: 1,
      truncated: true,
    })
    expect(answer.body).toEqual(
      await h.platform.actions.run(h.platform.scope, actor(OTHER), {
        target: uri,
        action: 'doc.read',
        input: { include: ['comments'], limit: 5 },
      }),
    )
    expect(
      (await h.call('GET', `${V1}/objects/projection?uri=team`, { token: await token() })).status,
    ).toBe(400)
    expect(
      (await h.call('GET', `${V1}/objects/projection?uri=${uri}&limit=0`, { token: await token() }))
        .status,
    ).toBe(400)
  })

  it('carries out an action asked over REST exactly as one asked in process', async () => {
    await enabled()
    const made = await page('Spec')
    const uri = `obj:doc:${SPACE}:${made.doc_id}`
    const block = /<!-- blk:([A-Za-z0-9_-]+) -->/.exec(
      String(
        recordOf(
          (
            await h.call('GET', `${V1}/objects/projection?uri=${encodeURIComponent(uri)}`, {
              token: owner,
            })
          ).body,
        )['body_markdown'],
      ),
    )![1]!
    const done = await h.call('POST', `${V1}/actions`, {
      token: await token(),
      body: {
        target: uri,
        action: 'doc.patch_blocks',
        input: {
          ops: [{ op: 'replace', block_id: block, markdown: 'Changed over REST.' }],
          mode: 'suggestion',
        },
      },
    })
    expect(done.status).toBe(200)
    expect(field(recordOf(done.body), 'result')).toMatchObject({ mode: 'suggestion', version: 2 })
    // It was told of as any write is.
    expect(h.failures).toEqual([])

    const asked = await h.call('GET', `${V1}/actions/help?target=${encodeURIComponent(uri)}`, {
      token: owner,
    })
    expect(recordOf(asked.body)['permissions']).toEqual([
      'view',
      'comment',
      'suggest',
      'edit',
      'approve',
      'admin',
    ])
    expect(listOf(recordOf(asked.body)['actions']).map(({ name }) => name)).toContain(
      'doc.patch_blocks',
    )
    for (const body of [{}, { target: uri }, { action: 'doc.read' }]) {
      expect((await h.call('POST', `${V1}/actions`, { token: owner, body })).status).toBe(400)
    }
    expect(
      errorOf(
        await h.call('POST', `${V1}/actions`, {
          token: owner,
          body: { target: uri, action: 'nope' },
        }),
      ),
    ).toMatchObject({
      code: 'invalid_params',
      details: { action: 'unknown_action' },
    })
  })

  it('searches a Space as the account may see it', async () => {
    await enabled()
    await page('Release checklist')
    const found = await h.call('GET', `${V1}/search?space_id=${SPACE}&q=Release`, {
      token: await token(),
    })
    expect(recordOf(found.body)['total']).toBe(1)
    expect(listOf(recordOf(found.body)['hits'])[0]).toMatchObject({ title: 'Release checklist' })
    expect(
      (
        await h.call('GET', `${V1}/search?space_id=${SPACE}&q=${'x'.repeat(501)}`, {
          token: await token(),
        })
      ).status,
    ).toBe(400)
    expect(
      (await h.call('GET', `${V1}/search?space_id=nowhere&q=x`, { token: await token() })).status,
    ).toBe(404)
  })

  it('lists the notices an account may read, counts them, and marks them read', async () => {
    await enabled()
    const mine = await page('Spec')
    const deliver = (to: string, object_uri: string, at: string) =>
      h.platform.kernel.inbox.deliver({
        recipient_ids: [to],
        event_type: 'object.mentioned',
        space_id: SPACE,
        source_domain: 'comment',
        object_uri,
        dedup_key: `mention:${at}`,
        title: 'Spec',
        summary: at,
        actor_id: NICK.account_id,
      })
    await deliver(AGENT2.account_id, `obj:doc:${SPACE}:${mine.doc_id}`, 'first')
    await deliver(AGENT2.account_id, CORE_ROOM, 'second')
    await h.platform.kernel.inbox.deliver({
      recipient_ids: [AGENT2.account_id],
      event_type: 'proposal.requested',
      space_id: null,
      source_domain: 'proposal',
      object_uri: `obj:doc:${SPACE}:${mine.doc_id}`,
      dedup_key: 'asked:1',
      title: 'Approve the spec',
      actor_id: NICK.account_id,
    })
    await deliver(NICK.account_id, `obj:doc:${SPACE}:${mine.doc_id}`, 'not yours')
    const token_ = await token(AGENT2)

    const inbox = await h.call('GET', `${V1}/inbox`, { token: token_ })
    const items = listOf(recordOf(inbox.body)['items'])
    // Newest first. The second is about a chat this account does not pass the Tags of, and is not shown, as the chat would not be.
    expect(items.map(({ event_type, summary }) => [event_type, summary])).toEqual([
      ['proposal.requested', ''],
      ['object.mentioned', 'first'],
    ])
    expect(recordOf(recordOf(inbox.body)['unread'])).toEqual({
      total: 2,
      approval: 1,
      assign_mention: 1,
      invite_system: 0,
    })
    // Only the approval is asked for, and it is the one counted.
    const approvals = await h.call('GET', `${V1}/inbox?category=approval`, { token: token_ })
    expect(listOf(recordOf(approvals.body)['items']).map(({ title }) => title)).toEqual([
      'Approve the spec',
    ])
    expect((await h.call('GET', `${V1}/inbox?category=nope`, { token: token_ })).status).toBe(400)
    expect((await h.call('GET', `${V1}/inbox?unread=maybe`, { token: token_ })).status).toBe(400)
  })

  it('marks notices read one by one or all at once, and never marks unread all at once', async () => {
    await enabled()
    await h.platform.kernel.inbox.deliver({
      recipient_ids: [OTHER.account_id],
      event_type: 'proposal.requested',
      space_id: SPACE,
      source_domain: 'proposal',
      object_uri: `space:${SPACE}`,
      dedup_key: 'asked:1',
      title: 'Approve the spec',
      actor_id: NICK.account_id,
    })
    await h.platform.kernel.inbox.deliver({
      recipient_ids: [OTHER.account_id],
      event_type: 'proposal.requested',
      space_id: SPACE,
      source_domain: 'proposal',
      object_uri: `space:${SPACE}`,
      dedup_key: 'asked:2',
      title: 'Approve the plan',
      actor_id: NICK.account_id,
    })
    const token_ = await token()
    const items = listOf(
      recordOf((await h.call('GET', `${V1}/inbox`, { token: token_ })).body)['items'],
    )
    const first = String(items[0]!['inbox_id'])
    const one = await h.call('POST', `${V1}/inbox/read`, {
      token: token_,
      body: { inbox_ids: [first] },
    })
    expect(recordOf(one.body)).toMatchObject({ changed: 1, unread: { total: 1 } })
    expect((await h.call('POST', `${V1}/inbox/unread`, { token: token_, body: {} })).status).toBe(
      400,
    )
    expect(
      (await h.call('POST', `${V1}/inbox/unread`, { token: token_, body: { inbox_ids: 'all' } }))
        .status,
    ).toBe(400)
    const back = await h.call('POST', `${V1}/inbox/unread`, {
      token: token_,
      body: { inbox_ids: [first] },
    })
    expect(recordOf(back.body)).toMatchObject({ changed: 1, unread: { total: 2 } })
    const all = await h.call('POST', `${V1}/inbox/read`, { token: token_, body: {} })
    expect(recordOf(all.body)).toMatchObject({ changed: 2, unread: { total: 0 } })
    expect(
      listOf(
        recordOf((await h.call('GET', `${V1}/inbox?unread=true`, { token: token_ })).body)['items'],
      ),
    ).toEqual([])
    // Another account's notices are not this account's to mark.
    const other = await h.call('POST', `${V1}/inbox/read`, {
      token: owner,
      body: { inbox_ids: [first] },
    })
    expect(recordOf(other.body)).toMatchObject({ changed: 0 })
    const filed = await h.call('POST', `${V1}/inbox/archive`, {
      token: token_,
      body: { inbox_ids: [first] },
    })
    expect(recordOf(filed.body)).toMatchObject({ changed: 1 })
  })
})

describe('files', () => {
  it('are uploaded, read back as they are, versioned, and not run', async () => {
    await enabled()
    const notes = new TextEncoder().encode('<script>alert(1)</script>')
    const uploaded = await h.fetch('POST', `${V1}/spaces/${SPACE}/drive/files?name=notes.html`, {
      token: owner,
      body: notes,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })
    expect(uploaded.status).toBe(200)
    const node = recordOf(recordOf(await uploaded.json())['node'])
    const at = `${V1}/drive/${SPACE}/${String(node['node_id'])}`

    const content = await h.fetch('GET', `${at}/content`, { token: await token() })
    expect(content.status).toBe(200)
    expect(new Uint8Array(await content.arrayBuffer())).toEqual(notes)
    expect(content.headers.get('content-type')).toBe('text/html')
    expect(content.headers.get('content-security-policy')).toBe('sandbox')
    expect(content.headers.get('x-content-type-options')).toBe('nosniff')
    expect(content.headers.get('cache-control')).toBe('private, no-cache')
    const etag = String(content.headers.get('etag'))
    expect(etag).toBe(`"${String(node['latest_sha256'])}"`)
    // A copy that is still what the host has is not sent again.
    const same = await h.fetch('GET', `${at}/content`, {
      token: owner,
      headers: { 'if-none-match': etag },
    })
    expect(same.status).toBe(304)

    const version = await h.fetch('PUT', `${at}/versions`, {
      token: await token(),
      body: new TextEncoder().encode('second'),
      headers: { 'content-type': 'text/plain' },
    })
    expect(field(recordOf(recordOf(await version.json())['node']), 'version')).toBe(2)
    expect(await (await h.fetch('GET', `${at}/content`, { token: owner })).text()).toBe('second')

    // A file asked for under another Space is not the one the address names.
    expect(
      (
        await h.fetch('GET', `${V1}/drive/elsewhere/${String(node['node_id'])}/content`, {
          token: owner,
        })
      ).status,
    ).toBe(404)
    // Whoever is not in the Space is not answered.
    expect((await h.fetch('GET', `${at}/content`, { token: await h.token(OUTSIDER) })).status).toBe(
      403,
    )
    expect(
      (await h.call('POST', `${V1}/spaces/${SPACE}/drive/files`, { token: owner, body: {} }))
        .status,
    ).toBe(400)
  })

  it('takes a document picture only from someone who may edit it, and only as a picture', async () => {
    await enabled()
    const doc = await page('Picture')
    const docUri = `obj:doc:${SPACE}:${doc.doc_id}`
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
    const uploaded = await h.fetch(
      'POST',
      `${V1}/docs/images?doc_uri=${encodeURIComponent(docUri)}&name=tiny.png`,
      { token: owner, body: png, headers: { 'content-type': 'image/png' } },
    )
    expect(uploaded.status).toBe(200)
    const node = recordOf(recordOf(await uploaded.json())['node'])
    expect(node['uri']).toMatch(/^obj:drive:/)
    expect(String(node['uri'])).toContain(SPACE)

    const svg = await h.fetch(
      'POST',
      `${V1}/docs/images?doc_uri=${encodeURIComponent(docUri)}&name=tiny.svg`,
      {
        token: owner,
        body: new TextEncoder().encode('<svg></svg>'),
        headers: { 'content-type': 'image/svg+xml' },
      },
    )
    expect(svg.status).toBe(400)
    expect(recordOf(recordOf(await svg.json())['error'])).toMatchObject({
      code: 'invalid_params',
    })

    const denied = await h.fetch(
      'POST',
      `${V1}/docs/images?doc_uri=${encodeURIComponent(docUri)}&name=tiny.png`,
      {
        token: await h.token(OUTSIDER),
        body: png,
        headers: { 'content-type': 'image/png' },
      },
    )
    expect(denied.status).toBe(403)
  })

  it('refuse what is past a limit before reading it', async () => {
    const small = await openHost({
      capabilities: { limits: { maxFileBytes: 1024, maxSpaceBytes: 4096 } },
    })
    try {
      await small.call('POST', `${V1}/spaces/${SPACE}/enable-platform`, {
        token: await small.token(NICK),
        body: {},
      })
      const tooBig = await small.fetch('POST', `${V1}/spaces/${SPACE}/drive/files?name=big.bin`, {
        token: await small.token(NICK),
        body: new Uint8Array(2048),
        headers: { 'content-type': 'application/octet-stream' },
      })
      expect(tooBig.status).toBe(413)
      expect(recordOf(await tooBig.json())['error']).toMatchObject({
        code: 'payload_too_large',
        details: { limit: 'file', max_bytes: 1024 },
      })
      expect(
        listOf(
          recordOf(
            (
              await small.call('GET', `${V1}/spaces/${SPACE}/tree`, {
                token: await small.token(NICK),
              })
            ).body,
          )['drive'],
        ),
      ).toEqual([])
    } finally {
      await small.close()
    }
    // A JSON body past the JSON limit is refused the same way, on any route that reads one.
    const wide = await h.call('POST', `${V1}/actions`, {
      token: owner,
      body: {
        target: `space:${SPACE}`,
        action: 'space.search',
        input: { q: 'x'.repeat(1024 * 1024 + 8) },
      },
    })
    expect(wide.status).toBe(413)
    expect(errorOf(wide)).toMatchObject({ code: 'payload_too_large', details: { limit: 'body' } })
  })
})

describe('a host that lets nobody in from outside', () => {
  it('says it cannot do what it has no address for', async () => {
    const closed = await openHost({
      capabilities: { external_login: false, public_webhooks: false },
    })
    try {
      const asked = await closed.call('POST', `${V1}/me/identities/challenge`, {
        token: await closed.token(NICK),
        body: {},
      })
      expect(asked.status).toBe(501)
      expect(errorOf(asked)).toMatchObject({
        code: 'host_capability_unavailable',
        details: { capability: 'external_login' },
      })
      const hook = await closed.call('POST', `${V1}/spaces/${SPACE}/webhooks`, {
        token: await closed.token(NICK),
        body: { provider: 'github' },
      })
      expect(hook.status).toBe(403)
    } finally {
      await closed.close()
    }
  })

  it('answers only the origins it was told, when the interface is elsewhere', async () => {
    const cors = await openHost({ corsOrigins: ['https://ui.example.test'] })
    try {
      const asked = await cors.fetch('GET', `${V1}/host/capabilities`, {
        headers: { origin: 'https://ui.example.test' },
      })
      expect(asked.headers.get('access-control-allow-origin')).toBe('https://ui.example.test')
      const other = await cors.fetch('GET', `${V1}/host/capabilities`, {
        headers: { origin: 'https://evil.example.test' },
      })
      expect(other.headers.get('access-control-allow-origin')).toBeNull()
    } finally {
      await cors.close()
    }
  })
})

describe('what is never answered', () => {
  it('is an object of a Space the account is not in, or may not see — and not whether it is there', async () => {
    await enabled()
    const made = await page('Spec')
    const uri = `obj:doc:${SPACE}:${made.doc_id}`
    const stranger = await h.token(OUTSIDER)
    expect(
      errorOf(
        await h.call('GET', `${V1}/objects/projection?uri=${encodeURIComponent(uri)}`, {
          token: stranger,
        }),
      ),
    ).toMatchObject({ code: 'not_found' })
    expect(
      listOf(
        recordOf(
          (
            await h.call('POST', `${V1}/objects/resolve-cards`, {
              token: stranger,
              body: { uris: [uri, `obj:doc:${SPACE}:doc_nope`] },
            })
          ).body,
        )['cards'],
      ),
    ).toEqual([
      { object_uri: uri, state: 'forbidden' },
      { object_uri: `obj:doc:${SPACE}:doc_nope`, state: 'forbidden' },
    ])
    // A member who does not pass a chat's Tags is told the same of it as of a chat that is not there.
    const member = await h.token(AGENT2)
    for (const at of [CORE_ROOM, 'obj:im:team:room_nope']) {
      const graph = await h.call('GET', `${V1}/objects/graph?uri=${encodeURIComponent(at)}`, {
        token: member,
      })
      expect(errorOf(graph)['code']).toBe('permission_denied')
      expect(
        errorOf(
          await h.call('GET', `${V1}/objects/projection?uri=${encodeURIComponent(at)}`, {
            token: member,
          }),
        ),
      ).toMatchObject({ code: 'permission_denied' })
    }
    // An action is no way around it.
    expect(
      errorOf(
        await h.call('POST', `${V1}/actions`, {
          token: stranger,
          body: { target: uri, action: 'doc.read' },
        }),
      ),
    ).toMatchObject({ code: 'not_found' })
  })

  it('is the inside of a failure the platform did not raise', async () => {
    const broken = await openHost({
      listSpaces: async () => Promise.reject(new Error('SECRET: driver stack')),
    })
    try {
      const answer = await broken.call('GET', `${V1}/me`, { token: await broken.token(NICK) })
      expect(answer.status).toBe(500)
      expect(JSON.stringify(answer.body)).not.toContain('SECRET')
      expect(errorOf(answer)['code']).toBe('internal_error')
      // The host is told, so that it is not lost.
      expect(String((broken.failures[0] as Error).message)).toContain('SECRET')
    } finally {
      await broken.close()
    }
  })
})

// A platform error answers with the status its code says, everywhere.
it('answers every refusal with the status its code says', async () => {
  const cases: Array<[Promise<{ status: number; body: unknown }>, number, string]> = [
    [h.call('GET', `${V1}/me`), 401, 'unauthorized'],
    [
      h.call('POST', `${V1}/spaces/${SPACE}/enable-platform`, {
        token: await h.token(AGENT2),
        body: {},
      }),
      403,
      'permission_denied',
    ],
    [h.call('GET', `${V1}/objects/projection?uri=what`, { token: owner }), 400, 'invalid_params'],
    // A Space this host does not have is not here, whoever asks.
    [h.call('GET', `${V1}/search?space_id=nowhere&q=x`, { token: owner }), 404, 'not_found'],
    [
      h.call('POST', `${V1}/inbox/read`, { token: await token(OTHER, 'platform:read'), body: {} }),
      403,
      'permission_denied',
    ],
  ]
  for (const [asked, status, code] of cases) {
    const answer = await asked
    const error = errorOf(answer)
    expect([answer.status, error['code']]).toEqual([status, code])
    expect(Object.keys(error).sort()).toEqual(expect.arrayContaining(['code', 'message']))
  }
})

describe('opening a Space', () => {
  const open = (host: HostHarness, who: string, body: unknown) =>
    host.call('POST', `${V1}/spaces`, { token: who, body })

  /**
   * A host that opens Spaces. The opener makes a Space owned by whoever
   * asked, and the host reads it from then on, the way a host that keeps
   * rooms reads the record `im-proto` made.
   */
  async function openingHost() {
    const asked: Array<{ actor: string; input: unknown }> = []
    const opened = new Map<string, SpaceSnapshot>()
    const host = await openHost({
      opened,
      openSpace: async (who, input) => {
        asked.push({ actor: who.account_id, input })
        const space_id = `fresh_${asked.length}`
        const owner = `${who.account_id}@${who.home_platform_node_id}`
        const space: SpaceSnapshot = {
          ...firstSpace(),
          space_id,
          name: input.name,
          owner_member_id: owner,
          tags: [],
          children: [],
          members: [
            {
              member_id: owner,
              actor: who.account_id,
              node_id: who.home_platform_node_id,
              role: 'owner',
              tag_ids: [],
            },
          ],
        }
        opened.set(space_id, space)
        return space
      },
    })
    return { host, asked, opened }
  }

  it('is not offered by a host that keeps no rooms of its own', async () => {
    const asked = await open(h, await token(), { name: 'Fresh' })
    expect(asked.status).toBe(501)
    expect(errorOf(asked)).toMatchObject({
      code: 'host_capability_unavailable',
      details: { capability: 'open_space' },
    })
    // Whoever asks is asked who they are first.
    expect((await h.call('POST', `${V1}/spaces`, { body: { name: 'Fresh' } })).status).toBe(401)
  })

  it('is opened for whoever asks, with the platform on in it', async () => {
    const { host, asked } = await openingHost()
    try {
      const who = await host.token(OTHER)
      const made = await open(host, who, { name: 'Fresh', members_visible: false })
      expect(made.status).toBe(201)
      expect(asked).toEqual([
        { actor: OTHER.account_id, input: { name: 'Fresh', members_visible: false } },
      ])
      expect(recordOf(made.body)['space']).toEqual({
        uri: 'space:fresh_1',
        space_id: 'fresh_1',
        name: 'Fresh',
        host_node_id: NODE,
        host_domain: `${NODE}.local`,
        role: 'owner',
        enabled_modules: ['im', 'doc', 'work', 'drive'],
      })
      const config = recordOf(recordOf(made.body)['config'])
      expect(config).toMatchObject({ space_id: 'fresh_1', host_domain: `${NODE}.local` })
      expect(JSON.parse(String(config['enabled_modules_json']))).toEqual([
        'im',
        'doc',
        'work',
        'drive',
      ])
      expect(await host.platform.kernel.repos.spaceConfigs.get('fresh_1')).toEqual(config)
      // The host reads the Space from then on, and the account holds it as its owner.
      const me = recordOf((await host.call('GET', `${V1}/me`, { token: who })).body)
      expect(
        listOf(me['spaces']).map((space) => [field(space, 'space_id'), field(space, 'role')]),
      ).toEqual([
        [SPACE, 'member'],
        ['fresh_1', 'owner'],
      ])
      // What was done is written: the Space was opened, and the platform turned on in it.
      const audit = await host.store.repos.audit.list('fresh_1')
      expect(audit.map(({ action }) => action).sort()).toEqual([
        'space.enable_platform',
        'space.open',
      ])
      // Only the modules asked for are turned on, and the chat is on whatever else is.
      const docs = await open(host, who, { name: 'Docs', modules: ['doc'] })
      expect(docs.status).toBe(201)
      expect(field(recordOf(recordOf(docs.body)['space']), 'enabled_modules')).toEqual([
        'im',
        'doc',
      ])
      expect(host.failures).toEqual([])
    } finally {
      await host.close()
    }
  })

  it('opens nothing for a body that cannot be answered', async () => {
    const { host, asked, opened } = await openingHost()
    try {
      const who = await host.token(OTHER)
      const cases: Array<[Record<string, unknown>, string]> = [
        [{}, 'name'],
        [{ name: '   ' }, 'name'],
        [{ name: 'Fresh', members_visible: 'yes' }, 'members_visible'],
        [{ name: 'Fresh', modules: 'nope' }, 'modules'],
        [{ name: 'Fresh', modules: ['doc', 'nope'] }, 'modules'],
      ]
      for (const [body, parameter] of cases) {
        const answer = await open(host, who, body)
        expect([answer.status, errorOf(answer)['code']]).toEqual([400, 'invalid_params'])
        expect(recordOf(errorOf(answer)['details'])).toEqual({ [parameter]: expect.any(String) })
      }
      expect(asked).toEqual([])
      expect(opened.size).toBe(0)
      expect(await host.store.repos.audit.list('')).toEqual([])
    } finally {
      await host.close()
    }
  })
})

describe('governing a Space', () => {
  const govern = (host: HostHarness, who: string, space: string, body: unknown) =>
    host.call('POST', `${V1}/spaces/${space}/governance`, { token: who, body })
  const space = (): SpaceSnapshot => ({
    ...firstSpace(),
    room_state_version: 4,
    tags: [
      { tag_id: 'core', name: '#核心研发' },
      { tag_id: 'new', name: '#新品' },
    ],
  })

  it('is not offered by a host that keeps no rooms of its own', async () => {
    const asked = await govern(h, await token(), SPACE, { action: 'space.tag.list' })
    expect([asked.status, errorOf(asked)]).toEqual([
      501,
      {
        code: 'host_capability_unavailable',
        message: expect.any(String),
        details: { capability: 'govern_space' },
      },
    ])
  })

  it('carries the question to im-proto as the account, and answers with what it gave and the Space as it is', async () => {
    const asked: Array<{ actor: string; space: string; action: string; params: unknown }> = []
    const host = await openHost({
      governSpace: async (actor, spaceId, action, params) => {
        asked.push({ actor: actor.account_id, space: spaceId, action, params })
        return {
          result: { status: 'accepted', tags: [{ tag_id: 'core' }] },
          space: space(),
          changed_to: action === 'space.tag.list' ? null : 4,
        }
      },
    })
    // What the host's channels are told of, as its event bus says it.
    const told: Array<{ event_type: string; actor_id: string; payload: unknown }> = []
    const listen = host.platform.kernel.events.on({
      name: 'test-space-changes',
      listener: (event) =>
        void told.push({
          event_type: event.event_type,
          actor_id: event.actor_id,
          payload: event.payload,
        }),
    })
    try {
      const who = await host.token(OTHER)
      const read = await govern(host, who, SPACE, { action: 'space.tag.list' })
      expect(read.status).toBe(200)
      expect(asked).toEqual([
        { actor: OTHER.account_id, space: SPACE, action: 'space.tag.list', params: {} },
      ])
      expect(recordOf(read.body)['result']).toEqual({
        status: 'accepted',
        tags: [{ tag_id: 'core' }],
      })
      expect(recordOf(read.body)['space']).toEqual(space())
      // A question is not written down.
      expect(
        (await host.store.repos.audit.list(SPACE)).filter(
          ({ action }) => action === 'space.govern',
        ),
      ).toEqual([])

      // What changed the Space is written down, by whoever asked and what they asked.
      const made = await govern(host, who, SPACE, {
        action: 'space.tag.create',
        params: { tag_id: 'new', name: '#新品' },
      })
      expect(made.status).toBe(200)
      expect(
        (await host.store.repos.audit.list(SPACE))
          .filter(({ action }) => action === 'space.govern')
          .map(({ actor_id, target_uri, after_summary }) => [actor_id, target_uri, after_summary]),
      ).toEqual([
        [OTHER.account_id, `space:${SPACE}`, JSON.stringify({ action: 'space.tag.create' })],
      ])
      // And the account's editors and sidebars are told, once, that the Space is not what it was.
      expect(told).toEqual([
        {
          event_type: 'space.state_changed',
          actor_id: OTHER.account_id,
          payload: { action: 'space.tag.create', room_state_version: 4 },
        },
      ])
      expect(host.failures).toEqual([])

      // Whoever is not in the Space is told nothing about it.
      expect(
        (await govern(host, await host.token(OUTSIDER), SPACE, { action: 'space.tag.list' }))
          .status,
      ).toBe(404)
      expect((await govern(host, who, 'nowhere', { action: 'space.tag.list' })).status).toBe(404)
      expect(asked).toHaveLength(2)
    } finally {
      listen()
      await host.close()
    }
  })

  it('reads the whole body before anything is carried out', async () => {
    const asked: string[] = []
    const host = await openHost({
      governSpace: async (_actor, spaceId, action) => {
        asked.push(action)
        return { result: {}, space: space(), changed_to: null }
      },
    })
    try {
      const who = await host.token(OTHER)
      for (const [body, parameter] of [
        [{}, 'action'],
        [{ action: 'room.tag.create' }, 'action'],
        [{ action: 'space.tag.create', params: 'core' }, 'params'],
        [{ action: 'space.tag.create', params: ['core'] }, 'params'],
      ] as const) {
        const answer = await govern(host, who, SPACE, body)
        expect([answer.status, errorOf(answer)['code']]).toEqual([400, 'invalid_params'])
        expect(recordOf(errorOf(answer)['details'])).toEqual({ [parameter]: expect.any(String) })
      }
      expect(asked).toEqual([])
      // Only a write may ask: a token that may read may not change a Space.
      expect(
        (
          await govern(host, await host.token(OTHER, 'platform:read'), SPACE, {
            action: 'space.tag.list',
          })
        ).status,
      ).toBe(403)
      expect(
        (
          await host.call('POST', `${V1}/spaces/${SPACE}/governance`, {
            body: { action: 'space.tag.list' },
          })
        ).status,
      ).toBe(401)
    } finally {
      await host.close()
    }
  })
})
