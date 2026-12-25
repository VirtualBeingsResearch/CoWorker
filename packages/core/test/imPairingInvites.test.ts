import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MAX_PAIRING_REQUEST_BYTES,
  signHopRequest,
  signPairingHopProof,
} from '../../im-proto/src/wire/index.js'
import { createImRuntime, type ImRuntime } from '../src/im/runtime.js'

const dirs: string[] = []
const runtimes: ImRuntime[] = []

function dataDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'im-pair-invites-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  while (runtimes.length) await runtimes.pop()!.close()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

async function createMesh(options: { fromLoopback?: boolean; now?: () => number } = {}) {
  const byNodeId = new Map<string, ImRuntime>()
  const outboundCalls: Array<{ from: string; to: string; pair: boolean }> = []

  async function spawn(name: string, endpoint = `https://${name.toLowerCase()}.example/a2a`) {
    const ref: { current?: ImRuntime } = {}
    const runtime = await createImRuntime({
      dataDir: dataDir(),
      name,
      endpoints: [endpoint],
      ...(options.now ? { now: options.now } : {}),
      transport: async (peer, frame, sendOpts) => {
        const sender = ref.current!
        outboundCalls.push({
          from: sender.identity.node_id,
          to: peer.node_id,
          pair: Boolean(sendOpts?.pairInvite),
        })
        const target = byNodeId.get(peer.node_id)
        if (!target) throw new Error('IM_TRANSPORT_UNAVAILABLE')
        const raw = new TextEncoder().encode(JSON.stringify(frame))
        const timestamp = new Date(options.now?.() ?? Date.now()).toISOString()
        const signature = await signHopRequest(raw, sender.identity, timestamp)
        const headers = new Headers({
          'x-im-node-id': sender.identity.node_id,
          'x-im-timestamp': timestamp,
          'x-im-signature': signature,
        })
        if (sendOpts?.pairInvite) {
          headers.set('x-im-pair-token-id', sendOpts.pairInvite.tokenId)
          headers.set(
            'x-im-pair-proof',
            await signPairingHopProof(
              raw,
              sendOpts.pairInvite.tokenId,
              sender.identity.node_id,
              timestamp,
              sendOpts.pairInvite.hopAuthKey,
            ),
          )
        }
        const received = await target.receive(raw, headers, {
          fromLoopback: options.fromLoopback,
        })
        return { pairStatus: received.pair_status }
      },
    })
    ref.current = runtime
    byNodeId.set(runtime.identity.node_id, runtime)
    runtimes.push(runtime)
    return runtime
  }

  return { spawn, outboundCalls }
}

describe('capability-token pairing invites in im-runtime', () => {
  it('completes one-way confirm pairing without waking recipient envelope listeners', async () => {
    const { spawn } = await createMesh()
    const bob = await spawn('Bob')
    const alice = await spawn('Alice')

    const bobEnvelopes: string[] = []
    bob.onEnvelope((env) => {
      bobEnvelopes.push(env.type)
    })

    const created = await bob.createPairInvite({ label: 'For Alice' })
    expect(created.invite.mode).toBe('confirm')
    expect(created.invite.max_uses).toBe(1)
    expect(created.invite.status).toBe('active')
    expect(created.invite_code.startsWith('im-pair:v1:')).toBe(true)

    const added = await alice.addPairingCode(created.invite_code, { note: 'Hi Bob, it is Alice' })
    expect(added.pair_status).toBe('pending')
    expect(added.peer.pairing_state).toBe('pending_outbound')
    expect(added.peer.paired).toBe(false)

    // Unapproved pairing request MUST NEVER invoke recipient envelope listeners (Agent isolation).
    expect(bobEnvelopes).toEqual([])
    expect(await bob.peers.get(alice.identity.node_id)).toBeUndefined()

    const requests = await bob.listPairRequests()
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      token_id: created.invite.token_id,
      invite_label: 'For Alice',
      requester_node_id: alice.identity.node_id,
      requester_name: 'Alice',
      requester_endpoint: 'https://alice.example/a2a',
      note: 'Hi Bob, it is Alice',
      status: 'pending',
    })

    // Retrying same request is idempotent and does not duplicate pending items.
    const retry = await alice.resendPairingRequest(bob.identity.node_id)
    expect(retry.pair_status).toBe('pending')
    expect(await bob.listPairRequests()).toHaveLength(1)

    // Approve on Bob -> pushes peer.pair.result -> Alice upgrades to paired.
    const approved = await bob.approvePairRequest(requests[0]!.request_id)
    expect(approved.peer.node_id).toBe(alice.identity.node_id)
    expect(approved.request.status).toBe('accepted')

    const bobOnAlice = await alice.peers.get(bob.identity.node_id)
    expect(bobOnAlice?.paired).toBe(true)
    expect(bobOnAlice?.pairing_state).toBe('paired')

    // Now normal paired messaging works both ways.
    const dm = await alice.sendEvent([bob.identity.node_id], 'peer.dm', {
      dm_id: 'dm-1',
      from_actor: 'main',
      from_name: 'Alice',
      to_actor: 'main',
      content: 'Hello after approval',
    })
    expect(dm.status).toBe('sent')
    expect(bobEnvelopes).toEqual(['peer.dm'])
  })

  it('supports single-use auto_accept and rejects reuse or invalid parameters', async () => {
    const { spawn } = await createMesh()
    const bob = await spawn('Bob')
    const alice = await spawn('Alice')
    const carol = await spawn('Carol')

    await expect(bob.createPairInvite({ mode: 'auto_accept', max_uses: 2 })).rejects.toMatchObject({
      code: 'IM_PAIR_INVITE_INVALID',
    })
    await expect(
      bob.createPairInvite({ mode: 'auto_accept', ttl_ms: 20 * 60 * 1000 }),
    ).rejects.toMatchObject({ code: 'IM_PAIR_INVITE_INVALID' })

    const created = await bob.createPairInvite({
      mode: 'auto_accept',
      ttl_ms: 10 * 60 * 1000,
      label: 'My laptop',
    })
    const result = await alice.addPairingCode(created.invite_code)
    expect(result.pair_status).toBe('paired')
    expect(result.peer.paired).toBe(true)
    expect((await bob.peers.get(alice.identity.node_id))?.paired).toBe(true)

    // Second node trying to reuse consumed single-use invite is silently rejected (401) and rolled back.
    await expect(carol.addPairingCode(created.invite_code)).rejects.toMatchObject({
      status: 401,
      code: 'IM_PAIR_INVITE_REJECTED',
    })
    expect(await carol.peers.get(bob.identity.node_id)).toBeUndefined()
    expect(await bob.peers.get(carol.identity.node_id)).toBeUndefined()
  })

  it('silently declines without outbound calls and revokes single-use invite', async () => {
    const { spawn, outboundCalls } = await createMesh()
    const bob = await spawn('Bob')
    const alice = await spawn('Alice')
    const carol = await spawn('Carol')

    const created = await bob.createPairInvite({ max_uses: 1 })
    await alice.addPairingCode(created.invite_code)

    // Single-use invite is claimed while pending, so Carol cannot claim it too.
    await expect(carol.addPairingCode(created.invite_code)).rejects.toMatchObject({
      status: 401,
      code: 'IM_PAIR_INVITE_REJECTED',
    })

    const callsBeforeDecline = outboundCalls.length
    const [pendingReq] = await bob.listPairRequests()
    const declined = await bob.declinePairRequest(pendingReq!.request_id)
    expect(declined.status).toBe('declined')
    // Zero outbound calls on decline (anti-SSRF & silent decline).
    expect(outboundCalls.length).toBe(callsBeforeDecline)

    // Invite was revoked upon decline of single-use slot.
    const [inv] = await bob.listPairInvites()
    expect(inv?.status).toBe('revoked')
    await expect(carol.addPairingCode(created.invite_code)).rejects.toMatchObject({
      status: 401,
      code: 'IM_PAIR_INVITE_REJECTED',
    })
  })

  it('prevents disabled peers from bypassing disable and warns on remote loopback endpoints', async () => {
    const { spawn, outboundCalls } = await createMesh({ fromLoopback: false })
    const bob = await spawn('Bob', 'https://bob.example/a2a')
    const localAlice = await spawn('LocalAlice', 'http://127.0.0.1:45678/a2a')

    const invite1 = await bob.createPairInvite({ label: 'Local DSH' })
    const sent = await localAlice.addPairingCode(invite1.invite_code)
    expect(sent.pair_status).toBe('pending')

    const [req] = await bob.listPairRequests()
    expect(req?.loopback_warning).toBe(true)

    const callsBeforeApprove = outboundCalls.length
    const approved = await bob.approvePairRequest(req!.request_id)
    // Loopback endpoint from non-loopback source is NOT stored as outbound URL and NOT contacted.
    expect(approved.peer.endpoint).toBeUndefined()
    expect(outboundCalls.length).toBe(callsBeforeApprove)

    // Disable LocalAlice on Bob.
    await bob.peers.update(localAlice.identity.node_id, { enabled: false })

    // auto_accept invite MUST NOT re-enable disabled peer.
    const autoInvite = await bob.createPairInvite({ mode: 'auto_accept' })
    await expect(localAlice.addPairingCode(autoInvite.invite_code)).rejects.toMatchObject({
      status: 401,
      code: 'IM_PAIR_INVITE_REJECTED',
    })
    expect((await bob.peers.get(localAlice.identity.node_id))?.enabled).toBe(false)

    // confirm invite flags existing_disabled and refuses silent re-enable without explicit flag.
    const confirmInvite = await bob.createPairInvite({ mode: 'confirm' })
    await localAlice.addPairingCode(confirmInvite.invite_code)
    const pendingDisabled = (await bob.listPairRequests()).find((r) => r.status === 'pending')
    expect(pendingDisabled?.existing_disabled).toBe(true)
    await expect(bob.approvePairRequest(pendingDisabled!.request_id)).rejects.toMatchObject({
      status: 409,
      code: 'IM_PEER_DISABLED',
    })
    const reenabled = await bob.approvePairRequest(pendingDisabled!.request_id, { reEnable: true })
    expect(reenabled.peer.enabled).toBe(true)
  })

  it('rejects oversized, expired, revoked, and tampered pairing requests cleanly', async () => {
    let clock = Date.parse('2026-01-01T00:00:00.000Z')
    const { spawn } = await createMesh({ now: () => clock })
    const bob = await spawn('Bob')
    const alice = await spawn('Alice')

    // Oversized body (> 32 KiB) returns 413 immediately.
    const invite = await bob.createPairInvite({ ttl_ms: 60_000 })
    const huge = new Uint8Array(MAX_PAIRING_REQUEST_BYTES + 1)
    await expect(
      bob.receive(
        huge,
        new Headers({
          'x-im-node-id': alice.identity.node_id,
          'x-im-timestamp': new Date(clock).toISOString(),
          'x-im-signature': 'x',
          'x-im-pair-token-id': invite.invite.token_id,
          'x-im-pair-proof': 'y',
        }),
      ),
    ).rejects.toMatchObject({ status: 413 })

    // Revoked invite rejects with 401.
    expect(await bob.revokePairInvite(invite.invite.token_id)).toBe(true)
    await expect(alice.addPairingCode(invite.invite_code)).rejects.toMatchObject({ status: 401 })

    // Expired invite rejects on sender or receiver.
    const shortInvite = await bob.createPairInvite({ ttl_ms: 5_000 })
    clock += 10_000
    await expect(alice.addPairingCode(shortInvite.invite_code)).rejects.toMatchObject({
      code: 'IM_PAIR_INVITE_EXPIRED',
    })
    expect(
      await bob.canAcceptPairingRequestHeader(
        new Headers({
          'x-im-node-id': alice.identity.node_id,
          'x-im-pair-token-id': shortInvite.invite.token_id,
        }),
      ),
    ).toBe(false)
  })

  it('pairs outbound_only nodes without loopback_warning and delivers queued frames over reverse stream', async () => {
    const { spawn, outboundCalls } = await createMesh({ fromLoopback: false })
    const bob = await spawn('Bob', 'https://bob.example/a2a')
    const natDir = dataDir()
    const ref: { current?: ImRuntime } = {}
    const natAlice = await createImRuntime({
      dataDir: natDir,
      name: 'NatAlice',
      reachability: 'outbound_only',
      endpoints: [],
      transport: async (peer, frame, sendOpts) => {
        if (peer.node_id !== bob.identity.node_id) throw new Error('IM_TRANSPORT_UNAVAILABLE')
        const sender = ref.current!
        const raw = new TextEncoder().encode(JSON.stringify(frame))
        const timestamp = new Date().toISOString()
        const signature = await signHopRequest(raw, sender.identity, timestamp)
        const headers = new Headers({
          'x-im-node-id': sender.identity.node_id,
          'x-im-timestamp': timestamp,
          'x-im-signature': signature,
        })
        if (sendOpts?.pairInvite) {
          headers.set('x-im-pair-token-id', sendOpts.pairInvite.tokenId)
          headers.set(
            'x-im-pair-proof',
            await signPairingHopProof(
              raw,
              sendOpts.pairInvite.tokenId,
              sender.identity.node_id,
              timestamp,
              sendOpts.pairInvite.hopAuthKey,
            ),
          )
        }
        const received = await bob.receive(raw, headers, { fromLoopback: false })
        return { pairStatus: received.pair_status }
      },
    })
    ref.current = natAlice
    runtimes.push(natAlice)

    const invite = await bob.createPairInvite({ label: 'NAT Laptop' })
    const inspected = await natAlice.inspectPairingCode(invite.invite_code)
    expect(inspected).toMatchObject({
      valid: true,
      kind: 'invite',
      node_id: bob.identity.node_id,
      scope: 'direct_https',
      warnings: [],
    })

    const added = await natAlice.addPairingCode(invite.invite_code)
    expect(added.pair_status).toBe('pending')

    const [req] = await bob.listPairRequests()
    expect(req?.requester_reachability).toBe('outbound_only')
    expect(req?.loopback_warning).toBeUndefined()

    // Approving an outbound_only peer performs zero outbound HTTP pushes and queues peer.pair.result.
    const callsBefore = outboundCalls.length
    const approved = await bob.approvePairRequest(req!.request_id)
    expect(approved.peer.reachability).toBe('outbound_only')
    expect(approved.peer.endpoint).toBeUndefined()
    expect(outboundCalls.length).toBe(callsBefore)

    // Sending a DM while NAT peer is offline queues cleanly in outbox.
    const queuedDm = await bob.sendEvent([natAlice.identity.node_id], 'peer.dm', {
      dm_id: 'dm-offline-1',
      from_actor: 'main',
      from_name: 'Bob',
      to_actor: 'main',
      content: 'Queued while offline',
    })
    expect(queuedDm.status).toBe('queued')

    const offlineDiag = await bob.diagnose()
    expect(offlineDiag.peers.find((p) => p.node_id === natAlice.identity.node_id)).toMatchObject({
      transport_mode: 'reverse_stream',
      reverse_connected: false,
      outbound_endpoint_missing: false,
    })

    // Opening reverse stream immediately drains peer.pair.result + queued DM.
    const receivedFrames: string[] = []
    let streamClosed = false
    const closeStream = await bob.openReverseStream(
      natAlice.identity.node_id,
      (frame) => {
        receivedFrames.push(frame.event_id)
      },
      () => {
        streamClosed = true
      },
    )
    expect(receivedFrames.length).toBe(2)
    expect(bob.isReverseStreamConnected(natAlice.identity.node_id)).toBe(true)
    expect((await bob.peers.get(natAlice.identity.node_id))?.reverse_connected).toBe(true)
    expect((await bob.peers.get(natAlice.identity.node_id))?.online).toBe(true)

    const acked = await bob.acknowledgeReverseFrames(natAlice.identity.node_id, receivedFrames)
    expect(acked.acked).toEqual(receivedFrames)

    // Live DM while reverse stream is open delivers immediately.
    const liveDm = await bob.sendEvent([natAlice.identity.node_id], 'peer.dm', {
      dm_id: 'dm-live-2',
      from_actor: 'main',
      from_name: 'Bob',
      to_actor: 'main',
      content: 'Live over reverse stream',
    })
    expect(liveDm.status).toBe('sent')
    expect(receivedFrames).toContain(liveDm.event_id)

    // Disabling the peer immediately closes its active reverse stream.
    await bob.peers.update(natAlice.identity.node_id, { enabled: false })
    expect(streamClosed).toBe(true)
    expect(bob.isReverseStreamConnected(natAlice.identity.node_id)).toBe(false)
    closeStream()
  })
})
