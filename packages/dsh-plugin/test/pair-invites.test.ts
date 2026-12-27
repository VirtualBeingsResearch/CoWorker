import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_PAIRING_REQUEST_BYTES } from '@virtualbeings/im-proto/wire'
import { afterEach, describe, expect, it } from 'vitest'
import { createImRuntime, type ImRuntime } from '../../core/src/im/runtime.js'
import { HumanImRuntime, type HumanCredentials } from '../src/host/im/runtime.js'
import { frameOutcome, framePairStatus } from '../src/host/im/transport.js'

const credentialKey = 'coworker/human-identity'
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pair-invites-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

class TestCredentials implements HumanCredentials {
  private current: Awaited<ReturnType<HumanCredentials['modifyRecord']>>
  private lock = Promise.resolve()

  modifyRecord(_key: string, mutate: Parameters<HumanCredentials['modifyRecord']>[1]) {
    const op = this.lock.then(async () => {
      const next = await mutate(this.current)
      if (next) this.current = next
      return this.current
    })
    this.lock = op.then(
      () => undefined,
      () => undefined,
    )
    return op
  }
}

async function startHuman(
  label: string,
  extra: Partial<Parameters<typeof HumanImRuntime.start>[0]> = {},
) {
  const dir = await tempDir()
  const runtime = await HumanImRuntime.start({
    credentials: new TestCredentials(),
    credentialKey,
    databasePath: join(dir, 'im.sqlite'),
    label,
    ...extra,
  })
  cleanups.push(() => runtime.close())
  return runtime
}

async function startCoworker(name: string) {
  const dir = await tempDir()
  const ref: { current?: ImRuntime } = {}
  const server = createServer((req, res) => {
    void (async () => {
      if (req.url !== '/a2a' || req.method !== 'POST') {
        res.writeHead(404).end()
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const body = Buffer.concat(chunks)
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v)
      }
      try {
        const result = await ref.current!.receive(body, headers, {
          fromLoopback: !req.headers['x-forwarded-for'],
        })
        res.writeHead(202, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            accepted: true,
            status: result.status,
            ...(result.pair_status ? { pair_status: result.pair_status } : {}),
          }),
        )
      } catch (error) {
        const status =
          typeof error === 'object' && error !== null && 'status' in error
            ? Number((error as { status: unknown }).status)
            : 500
        res.writeHead(status >= 400 && status <= 599 ? status : 500).end()
      }
    })()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing listener')
  const endpoint = `http://127.0.0.1:${address.port}/a2a`
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  )
  const runtime = await createImRuntime({
    dataDir: dir,
    name,
    endpoints: [endpoint],
  })
  ref.current = runtime
  cleanups.push(() => runtime.close())
  return { runtime, endpoint }
}

async function listenRaw(handler: RequestListener) {
  const server = createServer(handler)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing listener')
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  )
  return `http://127.0.0.1:${address.port}/a2a`
}

describe('DSH capability-token pairing invites', () => {
  it('completes DSH <-> DSH one-way confirm pairing and immediate DM exchange', async () => {
    const bob = await startHuman('Bob')
    const alice = await startHuman('Alice')

    const created = await bob.createPairInvite({ label: 'For Alice' })
    expect(created.invite.mode).toBe('confirm')
    expect(created.invite.status).toBe('active')
    expect(created.inviteCode.startsWith('im-pair:v1:')).toBe(true)

    const added = await alice.addPairing(created.inviteCode, undefined, { note: 'Hey Bob!' })
    expect(added.pairStatus).toBe('pending')
    expect(added.pairingState).toBe('pending_outbound')
    expect(bob.listPeers()).toHaveLength(0)

    const requests = bob.listPairRequests()
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      inviteLabel: 'For Alice',
      requesterNodeId: alice.identity().nodeId,
      requesterName: 'Alice',
      note: 'Hey Bob!',
      status: 'pending',
    })

    // Idempotent retry does not duplicate pending requests.
    const retried = await alice.resendPairingRequest(bob.identity().nodeId)
    expect(retried.pairStatus).toBe('pending')
    expect(bob.listPairRequests()).toHaveLength(1)

    const approved = await bob.respondPairRequest(requests[0]!.requestId, 'accept')
    expect(approved.request.status).toBe('accepted')
    expect(approved.peer?.nodeId).toBe(alice.identity().nodeId)

    // Bob pushes peer.pair.result so Alice automatically upgrades to paired.
    await expect
      .poll(() => alice.listPeers().find((p) => p.nodeId === bob.identity().nodeId)?.pairingState)
      .toBeUndefined()

    const sent = await alice.sendDm(bob.identity().nodeId, 'default', 'Hello Bob!')
    expect(sent.status).toBe('sent')
    expect(bob.listMessages(alice.identity().nodeId, 'default')).toHaveLength(1)
  })

  it('interoperates DSH <-> CoWorker in both directions without waking CoWorker agent before approval', async () => {
    const coworker = await startCoworker('Aster')
    const human = await startHuman('Alice')
    const cwEnvelopes: string[] = []
    coworker.runtime.onEnvelope((env) => {
      cwEnvelopes.push(env.type)
    })

    // Direction 1: CoWorker creates confirm invite -> DSH imports -> CoWorker approves -> DM works.
    const cwInvite = await coworker.runtime.createPairInvite({ label: 'Alice DSH' })
    const addedCw = await human.addPairing(cwInvite.invite_code, undefined, {
      note: 'Connecting from DSH',
    })
    expect(addedCw.pairStatus).toBe('pending')
    expect(addedCw.pairingState).toBe('pending_outbound')
    expect(cwEnvelopes).toEqual([])

    const cwRequests = await coworker.runtime.listPairRequests()
    expect(cwRequests).toHaveLength(1)
    expect(cwRequests[0]?.requester_node_id).toBe(human.identity().nodeId)
    await coworker.runtime.approvePairRequest(cwRequests[0]!.request_id)

    await expect
      .poll(
        () =>
          human.listPeers().find((p) => p.nodeId === coworker.runtime.identity.node_id)
            ?.pairingState,
      )
      .toBeUndefined()

    const msg = await human.sendDm(coworker.runtime.identity.node_id, 'main', 'Hi Aster!')
    expect(msg.status).toBe('sent')
    expect(cwEnvelopes).toEqual(['peer.dm'])

    // Direction 2: DSH creates auto_accept invite -> CoWorker imports -> immediately paired!
    const human2 = await startHuman('Carol')
    const autoInvite = await human2.createPairInvite({
      mode: 'auto_accept',
      ttlMs: 10 * 60 * 1000,
    })
    const cwAdded = await coworker.runtime.addPairingCode(autoInvite.inviteCode)
    expect(cwAdded.pair_status).toBe('paired')
    expect(cwAdded.peer.paired).toBe(true)
    expect(human2.listPeers().some((p) => p.nodeId === coworker.runtime.identity.node_id)).toBe(
      true,
    )
  })

  it('supports single-use auto_accept, silent decline, NAT probe promotion, and relay passthrough', async () => {
    const bob = await startHuman('Bob')
    const alice = await startHuman('Alice')
    const carol = await startHuman('Carol')

    // Auto-accept consumes single-use invite and rejects reuse with invite_rejected.
    const auto = await bob.createPairInvite({ mode: 'auto_accept', ttlMs: 5 * 60 * 1000 })
    const fast = await alice.addPairing(auto.inviteCode)
    expect(fast.pairStatus).toBe('paired')
    expect(fast.pairingState).toBeUndefined()
    await expect(carol.addPairing(auto.inviteCode)).rejects.toMatchObject({
      code: 'invite_rejected',
    })
    expect(carol.listPeers()).toHaveLength(0)

    // Silent decline revokes single-use invite without outbound callback.
    let carolHits = 0
    const sinkEndpoint = await listenRaw((_req, res) => {
      carolHits += 1
      res
        .writeHead(202, { 'content-type': 'application/json' })
        .end('{"accepted":true,"status":"delivered"}')
    })
    const invite2 = await bob.createPairInvite({ maxUses: 1 })
    await carol.addPairing(invite2.inviteCode)
    const pendingCarol = bob.listPairRequests().find((r) => r.status === 'pending')!
    const declined = await bob.respondPairRequest(pendingCarol.requestId, 'decline')
    expect(declined.request.status).toBe('declined')
    expect(carolHits).toBe(0)
    expect(bob.listPairInvites().find((i) => i.tokenId === invite2.invite.tokenId)?.status).toBe(
      'revoked',
    )
    void sinkEndpoint

    // NAT fallback: approve without callback (keepLoopbackEndpoint=false on remote loopback warning),
    // then Alice promotes to paired via probePeer.
    const dave = await startHuman('Dave')
    const daveInvite = await dave.createPairInvite({ maxUses: 1 })
    let sawPairHeaders = false
    const relayedAlice = await startHuman('RelayedAlice', {
      relayPost: async (_nodeId, body, headers, _signal, _fallback, _onError, onPairStatus) => {
        if (headers['x-im-pair-token-id'] && headers['x-im-pair-proof']) sawPairHeaders = true
        const response = await fetch(dave.identity().endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': '203.0.113.10',
            ...headers,
          },
          body: new Uint8Array(body),
        })
        const bytes = Buffer.from(await response.arrayBuffer())
        const outcome = frameOutcome(response.status, bytes)
        if (outcome === 'sent') onPairStatus?.(framePairStatus(bytes))
        return outcome
      },
    })
    const viaRelay = await relayedAlice.addPairing(daveInvite.inviteCode)
    expect(sawPairHeaders).toBe(true)
    expect(viaRelay.pairStatus).toBe('pending')

    const daveReq = dave.listPairRequests()[0]!
    expect(daveReq.loopbackWarning).toBe(true)
    const daveApproved = await dave.respondPairRequest(daveReq.requestId, 'accept')
    expect(daveApproved.peer?.endpoint).toBe('')
    // Still pending on relayedAlice because Dave did not call back loopback; probePeer promotes it!
    const probe = await relayedAlice.probePeer(dave.identity().nodeId)
    expect(probe.ok).toBe(true)
    expect(
      relayedAlice.listPeers().find((p) => p.nodeId === dave.identity().nodeId)?.pairingState,
    ).toBeUndefined()
  })

  it('rejects oversized pairing bodies (413), unknown tokens (401), and disabled peer bypass', async () => {
    const bob = await startHuman('Bob')
    const alice = await startHuman('Alice')
    const inv = await bob.createPairInvite()

    // Unknown token -> 401 without creating any request.
    const unknownRes = await fetch(bob.identity().endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-im-node-id': alice.identity().nodeId,
        'x-im-timestamp': new Date().toISOString(),
        'x-im-signature': 'x',
        'x-im-pair-token-id': 'pair_AAAAAAAAAAAAAAAA',
        'x-im-pair-proof': 'y',
      },
      body: '{}',
    })
    expect(unknownRes.status).toBe(401)
    expect(bob.listPairRequests()).toHaveLength(0)

    // Oversized body (> 32 KiB) with valid token_id -> 413 before HMAC/decrypt.
    const oversizedRes = await fetch(bob.identity().endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-im-node-id': alice.identity().nodeId,
        'x-im-timestamp': new Date().toISOString(),
        'x-im-signature': 'x',
        'x-im-pair-token-id': inv.invite.tokenId,
        'x-im-pair-proof': 'y',
      },
      body: 'a'.repeat(MAX_PAIRING_REQUEST_BYTES + 1),
    })
    expect(oversizedRes.status).toBe(413)

    // Disabled peer cannot bypass disable via auto_accept and needs explicit reEnable under confirm.
    const auto1 = await bob.createPairInvite({ mode: 'auto_accept' })
    await alice.addPairing(auto1.inviteCode)
    await bob.updatePeer(alice.identity().nodeId, { enabled: false })

    const auto2 = await bob.createPairInvite({ mode: 'auto_accept' })
    await expect(alice.addPairing(auto2.inviteCode)).rejects.toMatchObject({
      code: 'invite_rejected',
    })
    expect(bob.listPeers().find((p) => p.nodeId === alice.identity().nodeId)?.enabled).toBe(false)

    const confirm = await bob.createPairInvite({ mode: 'confirm' })
    await alice.addPairing(confirm.inviteCode)
    const pending = bob.listPairRequests().find((r) => r.status === 'pending')!
    expect(pending.existingDisabled).toBe(true)
    await expect(bob.respondPairRequest(pending.requestId, 'accept')).rejects.toMatchObject({
      code: 'peer_disabled',
    })
    const reenabled = await bob.respondPairRequest(pending.requestId, 'accept', { reEnable: true })
    expect(reenabled.peer?.enabled).toBe(true)
  })
})
