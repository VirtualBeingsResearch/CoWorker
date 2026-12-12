/**
 * A Space moving from one host to another, whole (TC-HOST-05).
 */
import { describe, expect, it } from 'vitest'
import {
  MIGRATION_LIMITS,
  BUNDLE_MEDIA_TYPE,
  unpackBundle,
} from '../../../src/host/migration/index.js'
import { openMoveHost, recordOf } from './harness.js'

/** The files of a bundle, read whole with the reader a host reads one with. */
const filesOf = async (bundle: Uint8Array): Promise<Map<string, Buffer>> => {
  const files = new Map<string, Buffer>()
  await unpackBundle(
    (async function* () {
      yield bundle
    })(),
    MIGRATION_LIMITS,
    {
      // The manifest is handed over as it was written; every other file is read in pieces.
      accept: async (_manifest, text) => void files.set('manifest.json', Buffer.from(text, 'utf8')),
      take: async (file, _place, chunks) => {
        const parts: Uint8Array[] = []
        for await (const chunk of chunks) parts.push(chunk)
        files.set(file.path, Buffer.concat(parts))
      },
    },
  )
  return files
}

const linesOf = (file: Buffer | undefined): string[] =>
  file ? file.toString('utf8').split('\n').filter(Boolean) : []

describe('a Space moving from one host to another', () => {
  it('leaves as a bundle and is taken in under the id it had', async () => {
    const a = await openMoveHost({ domain: 'team-a.com', publicUrl: 'https://team-a.com' })
    const b = await openMoveHost({ domain: 'team-b.com', publicUrl: 'https://team-b.com' })
    try {
      const nick = await a.account('nick')
      const space = await a.openSpace(nick, 'Core Engineering')
      const token = await a.token(nick)

      // ---- Leaving -------------------------------------------------------------------------------
      const exported = await a.fetch('POST', `/platform/v1/spaces/${space.space_id}/export`, {
        token,
      })
      expect(exported.status).toBe(200)
      expect(exported.headers.get('content-type')).toBe(BUNDLE_MEDIA_TYPE)
      expect(exported.headers.get('content-disposition')).toContain(
        `${space.space_id}.cwspace.tar.zst`,
      )
      const digest = exported.headers.get('x-space-bundle-sha256')
      expect(digest).toMatch(/^[0-9a-f]{64}$/)
      const bundle = new Uint8Array(await exported.arrayBuffer())

      const files = await filesOf(bundle)
      const manifest = JSON.parse(files.get('manifest.json')!.toString('utf8'))
      expect(manifest).toMatchObject({
        format: 'cwspace',
        version: 1,
        space_id: space.space_id,
        name: 'Core Engineering',
        from: { host_domain: 'team-a.com', im_node_id: a.host.node_id },
        not_carried: [
          { table: 'webhook_endpoints', reason: 'secret_sealed' },
          { table: 'webhook_deliveries', reason: 'ledger_of_the_source_host' },
        ],
      })
      expect(manifest.signer.key).toMatchObject({ kty: 'OKP', crv: 'Ed25519' })
      // No credential is in a bundle: only what anybody may read of an account.
      expect(linesOf(files.get('accounts.ndjson'))).toHaveLength(1)
      expect(files.get('accounts.ndjson')!.toString('utf8')).toContain(nick.account_id)
      for (const file of files.keys())
        expect(file).not.toMatch(/identities|devices|refresh|signing|oauth|session/)

      // Nothing more is written in the Space, and that is said to whoever asks.
      const frozen = recordOf(
        (
          await a.call('POST', '/platform/v1/actions', {
            token,
            json: {
              target: `space:${space.space_id}`,
              action: 'space.doc.create',
              input: { title: 'Late' },
            },
          })
        ).body,
      )
      expect(frozen['error']).toMatchObject({ code: 'space_migration_pending' })
      // It is still read.
      const info = await a.call(
        'GET',
        `/platform/v1/actions/help?target=${encodeURIComponent(`space:${space.space_id}`)}`,
        { token },
      )
      expect(info.status).toBe(200)

      // ---- Arriving ------------------------------------------------------------------------------
      const there = await b.account('nick')
      const tokenB = await b.token(there)
      const staged = await b.call('POST', '/platform/v1/spaces/imports', {
        token: tokenB,
        body: new Blob([bundle]).stream(),
      })
      expect(staged.status).toBe(201)
      expect(staged.body).toMatchObject({
        space_id: space.space_id,
        stage: 'staged',
        name: 'Core Engineering',
        from: { host_domain: 'team-a.com', im_node_id: a.host.node_id },
        bundle_sha256: digest,
        accounts: [{ account_id: nick.account_id, handle: 'nick', role: 'owner' }],
      })
      // Taken in, but not here yet: nothing reads it and `im-proto` does not have it.
      expect(await b.host.rooms.hostedRoom(space.space_id)).toBeUndefined()
      expect(
        recordOf(
          (
            await b.call(
              'GET',
              `/platform/v1/actions/help?target=${encodeURIComponent(`space:${space.space_id}`)}`,
              { token: tokenB },
            )
          ).body,
        )['error'],
      ).toMatchObject({ code: 'not_found' })

      const committed = await b.call(
        'POST',
        `/platform/v1/spaces/imports/${space.space_id}/commit`,
        {
          token: tokenB,
          json: { accounts: { [nick.account_id]: there.account_id } },
        },
      )
      expect(committed.status).toBe(200)
      expect(committed.body).toMatchObject({ stage: 'committed' })

      const activated = await b.call(
        'POST',
        `/platform/v1/spaces/imports/${space.space_id}/activate`,
        {
          token: tokenB,
        },
      )
      expect(activated.status).toBe(200)
      const taken = recordOf(activated.body)
      expect(taken['space_id']).toBe(space.space_id)
      expect(taken['receipt']).toMatchObject({
        type: 'space.migration.receipt',
        space_id: space.space_id,
        bundle_sha256: digest,
        from: { host_domain: 'team-a.com', im_node_id: a.host.node_id },
        to: {
          host_domain: 'team-b.com',
          im_node_id: b.host.node_id,
          public_url: 'https://team-b.com',
        },
      })
      // `im-proto` has it, under the id it had, owned by the account of this host the owner was made to be.
      const room = b.host.rooms.hostedRoom(space.space_id)
      expect(room?.kind).toBe('space')
      expect(room?.members.map(({ actor, role }) => ({ actor, role }))).toEqual([
        { actor: there.account_id, role: 'owner' },
      ])
      expect((await b.leftBehind()).sort()).toEqual([])
      expect(a.failures).toEqual([])
      expect(b.failures).toEqual([])
    } finally {
      await a.close()
      await b.close()
    }
  })

  it('migrates a Space that references a suspended historical account without crashing or reactivating it', async () => {
    const a = await openMoveHost({ domain: 'team-a.com', publicUrl: 'https://team-a.com' })
    const b = await openMoveHost({ domain: 'team-b.com', publicUrl: 'https://team-b.com' })
    try {
      const nick = await a.account('nick')
      const former = await a.account('former')
      const space = await a.openSpace(nick, 'With Suspended')
      // Add former as a member, have them create a doc, then suspend them.
      const invited = await a.host.rooms.issueInvite({
        room_id: space.space_id,
        host_node_id: a.host.node_id,
        actor: nick.account_id,
        target_node_id: a.host.node_id,
        target_actor: former.account_id,
      })
      if (!('invite_id' in invited)) throw new Error('invite failed')
      await new Promise((done) => setTimeout(done, 5))
      await a.host.rooms.respondInvite(String(invited.invite_id), former.account_id, 'accept')
      await a.node.refresh()
      await a.platform.modules.doc.docs.create(
        { account_id: former.account_id, home_platform_node_id: a.host.node_id, kind: 'human' },
        { space_id: space.space_id, title: 'Former doc', markdown: 'Authored before departure' },
      )
      await a.store.repos.accounts.putAccount({ ...former, status: 'suspended' })

      const tokenA = await a.token(nick)
      const exported = await a.fetch('POST', `/platform/v1/spaces/${space.space_id}/export`, {
        token: tokenA,
      })
      expect(exported.status).toBe(200)
      const bundle = new Uint8Array(await exported.arrayBuffer())

      const there = await b.account('nick')
      const tokenB = await b.token(there)
      const staged = await b.call('POST', '/platform/v1/spaces/imports', {
        token: tokenB,
        body: new Blob([bundle]).stream(),
      })
      expect(staged.status).toBe(201)
      const committed = await b.call(
        'POST',
        `/platform/v1/spaces/imports/${space.space_id}/commit`,
        {
          token: tokenB,
          json: { accounts: { [nick.account_id]: there.account_id } },
        },
      )
      expect(committed.status).toBe(200)
      const activated = await b.call(
        'POST',
        `/platform/v1/spaces/imports/${space.space_id}/activate`,
        { token: tokenB },
      )
      expect(activated.status).toBe(200)
      const importedFormer = await b.store.repos.accounts.getAccount(former.account_id)
      expect(importedFormer?.status).toBe('suspended')
    } finally {
      await a.close()
      await b.close()
    }
  })
})
