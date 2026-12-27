import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createImRuntime, type ImRuntime } from '../../core/src/im/runtime.js'
import { HumanImRuntime, type HumanCredentials } from '../src/host/im/runtime.js'

const credentialKey = 'coworker/human-identity'
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-net-reverse-'))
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
  shared?: { dir: string; creds: TestCredentials },
) {
  const dir = shared?.dir ?? (await tempDir())
  const creds = shared?.creds ?? new TestCredentials()
  const runtime = await HumanImRuntime.start({
    credentials: creds,
    credentialKey,
    databasePath: join(dir, 'im.sqlite'),
    label,
    detectEndpointCandidates: async () => [],
    ...extra,
  })
  cleanups.push(() => runtime.close())
  return { runtime, dir, creds }
}

async function startCoworkerHttp(name: string) {
  const dir = await tempDir()
  const imRef: { current?: ImRuntime } = {}
  const server = createServer((req, res) => {
    void (async () => {
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v)
      }
      if (req.url === '/a2a' && req.method === 'POST') {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(chunk as Buffer)
        try {
          const result = await imRef.current!.receive(Buffer.concat(chunks), headers, {
            fromLoopback: false,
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
        return
      }
      if (req.url === '/a2a/stream' && req.method === 'GET') {
        let auth: { nodeId: string }
        try {
          auth = await imRef.current!.authenticateStreamRequest(
            'GET',
            '/a2a/stream',
            new Uint8Array(0),
            headers,
          )
        } catch {
          res.writeHead(401).end()
          return
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        })
        res.write(
          `event: ready\ndata: ${JSON.stringify({ node_id: imRef.current!.identity.node_id })}\n\n`,
        )
        const dispose = await imRef.current!.openReverseStream(
          auth.nodeId,
          (frame) => {
            if (!res.destroyed) {
              res.write(`event: frame\nid: ${frame.event_id}\ndata: ${JSON.stringify(frame)}\n\n`)
            }
          },
          () => {
            if (!res.destroyed) res.end()
          },
        )
        req.once('close', () => dispose())
        return
      }
      if (req.url === '/a2a/ack' && req.method === 'POST') {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(chunk as Buffer)
        const body = Buffer.concat(chunks)
        try {
          const auth = await imRef.current!.authenticateStreamRequest(
            'POST',
            '/a2a/ack',
            body,
            headers,
          )
          const parsed = JSON.parse(body.toString('utf8')) as { event_ids: string[] }
          const acked = await imRef.current!.acknowledgeReverseFrames(auth.nodeId, parsed.event_ids)
          res
            .writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify({ ok: true, acked: acked.acked }))
        } catch {
          res.writeHead(401).end()
        }
        return
      }
      res.writeHead(404).end()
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
        server.closeAllConnections()
      }),
  )
  const runtime = await createImRuntime({
    dataDir: dir,
    name,
    endpoints: [endpoint],
  })
  imRef.current = runtime
  cleanups.push(() => runtime.close())
  return { runtime, endpoint }
}

describe('DSH live network configuration, hot port rebind, self-probe, and reverse stream', () => {
  it('updates public HTTPS endpoint live, rebinds port with rollback on conflict, and persists across restarts', async () => {
    const { runtime, dir, creds } = await startHuman('Alice', {
      detectEndpointCandidates: async () => [
        {
          kind: 'tailscale',
          label: 'Tailscale (alice.tail.ts.net)',
          url: 'https://alice.tail.ts.net/a2a',
        },
      ],
    })
    const initial = await runtime.getNetworkConfig()
    expect(initial.scope).toBe('loopback_only')
    expect(initial.listenPort).toBeGreaterThan(0)
    expect(initial.candidates).toEqual([
      {
        kind: 'tailscale',
        label: 'Tailscale (alice.tail.ts.net)',
        url: 'https://alice.tail.ts.net/a2a',
      },
    ])

    // Live HTTPS endpoint update refreshes pairing code immediately without restarting.
    const updated = await runtime.updateNetworkConfig({
      mode: 'direct_https',
      publicEndpoint: 'https://alice.example.test',
    })
    expect(updated.config.publicEndpoint).toBe('https://alice.example.test/a2a')
    expect(updated.config.scope).toBe('direct_https')
    expect(updated.identity.endpoint).toBe('https://alice.example.test/a2a')
    const inspected = await runtime.inspectPairingCode(updated.identity.pairingCode)
    expect(inspected).toMatchObject({
      valid: false,
      error: 'self_node',
      endpoint: 'https://alice.example.test/a2a',
      scope: 'direct_https',
    })

    // Occupy a port and verify hot port rebind fails safely without dropping the previous listener.
    const blocker = createNetServer()
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>((resolve) => blocker.close(() => resolve())))
    const blockedPort = (blocker.address() as { port: number }).port
    await expect(runtime.updateNetworkConfig({ port: blockedPort })).rejects.toMatchObject({
      code: 'port_unavailable',
    })
    expect((await runtime.getNetworkConfig({ detectCandidates: false })).listenPort).toBe(
      initial.listenPort,
    )
    const stillReachable = await runtime.probeSelfEndpoint(
      `http://127.0.0.1:${initial.listenPort}/a2a`,
    )
    expect(stillReachable.ok).toBe(true)

    // Rebind to a fresh OS-assigned port (0) succeeds live and persists.
    const rebound = await runtime.updateNetworkConfig({ port: 0 })
    const newPort = rebound.config.listenPort
    expect(newPort).not.toBe(initial.listenPort)
    expect((await runtime.probeSelfEndpoint(`http://127.0.0.1:${newPort}/a2a`)).ok).toBe(true)

    // Restarting from the same SQLite database restores publicEndpoint, mode, and port.
    await runtime.close()
    const restarted = await startHuman('Alice', {}, { dir, creds })
    const restoredConfig = await restarted.runtime.getNetworkConfig({ detectCandidates: false })
    expect(restoredConfig.listenPort).toBe(newPort)
    expect(restoredConfig.publicEndpoint).toBe('https://alice.example.test/a2a')
    expect(restoredConfig.mode).toBe('direct_https')

    // Self-probe fails cleanly against a foreign HTTP server.
    const foreign = createServer((_req, res) => {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end('{"ok":true,"node_id":"im_other0000000"}')
    })
    await new Promise<void>((resolve) => foreign.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>((resolve) => foreign.close(() => resolve())))
    const foreignPort = (foreign.address() as { port: number }).port
    const mismatch = await restarted.runtime.probeSelfEndpoint(
      `http://127.0.0.1:${foreignPort}/a2a`,
    )
    expect(mismatch.ok).toBe(false)
    expect(mismatch.error).toBe('mismatch')
  })

  it('locks env-managed fields from runtime mutation with managed_by_env', async () => {
    const { runtime } = await startHuman('EnvLocked', {
      publicEndpoint: 'https://env.example.test/a2a',
      port: 0,
    })
    const cfg = await runtime.getNetworkConfig({ detectCandidates: false })
    expect(cfg.managedByEnv).toEqual({ endpoint: true, port: true })
    await expect(
      runtime.updateNetworkConfig({ publicEndpoint: 'https://other.example.test/a2a' }),
    ).rejects.toMatchObject({ code: 'managed_by_env' })
    await expect(runtime.updateNetworkConfig({ port: 45123 })).rejects.toMatchObject({
      code: 'managed_by_env',
    })
  })

  it('pairs an outbound_only DSH node with CoWorker and delivers peer.pair.result + DMs over /a2a/stream', async () => {
    const coworker = await startCoworkerHttp('Aster')
    const { runtime: human } = await startHuman('LaptopAlice', {
      reverseStreamBackoffMs: 100,
    })
    // Switch DSH into outbound_only mode (zero inbound public endpoint required).
    await human.updateNetworkConfig({ mode: 'outbound_only' })
    expect(human.identity().scope).toBe('outbound_only')
    expect(human.identity().endpoint).toBe('')

    const receivedOnCoworker: string[] = []
    coworker.runtime.onEnvelope((env) => {
      if (env.type === 'peer.dm') receivedOnCoworker.push(env.payload.content)
    })

    // CoWorker issues confirm invite -> outbound_only DSH imports -> CoWorker sees outbound_only without loopback_warning.
    const invite = await coworker.runtime.createPairInvite({ label: 'Alice NAT laptop' })
    const added = await human.addPairing(invite.invite_code, undefined, {
      note: 'From coffee shop',
    })
    expect(added.pairStatus).toBe('pending')
    expect(added.pairingState).toBe('pending_outbound')

    const requests = await coworker.runtime.listPairRequests()
    expect(requests).toHaveLength(1)
    expect(requests[0]?.requester_reachability).toBe('outbound_only')
    expect(requests[0]?.loopback_warning).toBeUndefined()

    // Approve on CoWorker -> peer.pair.result is queued for reverse stream; DSH receives & auto-promotes!
    await coworker.runtime.approvePairRequest(requests[0]!.request_id)
    await expect
      .poll(
        () =>
          human.listPeers().find((p) => p.nodeId === coworker.runtime.identity.node_id)
            ?.pairingState,
        { timeout: 5_000 },
      )
      .toBeUndefined()
    await expect
      .poll(
        () =>
          human.listPeers().find((p) => p.nodeId === coworker.runtime.identity.node_id)?.transport
            ?.reverseConnected,
        { timeout: 5_000 },
      )
      .toBe(true)

    // CoWorker sends DM to outbound_only DSH (zero inbound endpoint!) -> arrives over /a2a/stream & gets ACKed!
    const fromCoworker = await coworker.runtime.sendEvent(
      [human.identity().nodeId],
      'peer.dm',
      {
        dm_id: 'cw-to-nat-1',
        from_actor: 'main',
        from_name: 'Aster',
        to_actor: 'default',
        content: 'Delivered over reverse SSE stream!',
      },
      'chat',
    )
    expect(fromCoworker.status).toBe('sent')
    await expect
      .poll(
        () => human.listMessages(coworker.runtime.identity.node_id, 'main').map((m) => m.text),
        { timeout: 5_000 },
      )
      .toContain('Delivered over reverse SSE stream!')
    await expect
      .poll(
        async () =>
          (await coworker.runtime.health()).outbox.find(
            (record) => record.frame.event_id === fromCoworker.event_id,
          )?.state,
        { timeout: 5_000 },
      )
      .toBe('acked')

    // DSH replies back to CoWorker over normal POST /a2a.
    const reply = await human.sendDm(
      coworker.runtime.identity.node_id,
      'main',
      'Received loud and clear!',
    )
    expect(reply.status).toBe('sent')
    expect(receivedOnCoworker).toEqual(['Received loud and clear!'])

    // Diagnostics reflect live reverse stream status cleanly.
    const diag = await human.diagnose()
    expect(diag.node.scope).toBe('outbound_only')
    expect(diag.peers[0]).toMatchObject({
      nodeId: coworker.runtime.identity.node_id,
      reverseConnected: true,
    })
  })
})
