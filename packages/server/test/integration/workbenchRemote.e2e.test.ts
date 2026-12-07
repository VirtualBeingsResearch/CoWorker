import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, request } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getRequestListener } from '@hono/node-server'
import { AgentRuntime, Brain, CommunicationTokenRegistry, loadConfig } from '@coworker/core'
import { InMemoryMemoryStore, MemoryEngine, NoopEmbedder } from '@coworker/memory'
import { expect, it, vi } from 'vitest'
import { createImRuntime } from '../../../core/src/im/runtime.js'
import {
  deriveRelayServerCertificate,
  generateRelayCommunicationToken,
} from '../../../core/src/relay/crypto.js'
import { HumanImRuntime, type HumanCredentials } from '../../../dsh-plugin/src/host/im/runtime.js'
import { Workbench } from '../../../dsh-plugin/src/host/workbench/index.js'
import type { WorkbenchStatus } from '../../../dsh-plugin/src/host/workbench/contracts.js'
import { createApp } from '../../src/app.js'

const fixtureHost = 'coworker-relay-inner-v1' // CN of the generated fixture certificate.

type Credential = NonNullable<Awaited<ReturnType<HumanCredentials['modifyRecord']>>>

it('upgrades a legacy remote binding and retains two HTTPS pairings across restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'coworker-workbench-https-'))
  const cleanups: (() => Promise<void> | void)[] = []
  const cleanupErrors: unknown[] = []
  const records = new Map<string, Credential>()
  const credentials = {
    async readRecord(key: string) {
      return records.get(key)
    },
    async modifyRecord(
      key: string,
      mutate: (value: Credential | undefined) => Promise<Credential | undefined>,
    ) {
      const value = (await mutate(records.get(key))) ?? records.get(key)
      if (value) records.set(key, value)
      return value
    },
    async deleteRecord(key: string) {
      records.delete(key)
    },
  }
  const caByOrigin = new Map<string, string>()
  async function startCoworker(name: string, adminToken: string) {
    const dataDir = join(directory, name)
    const memory = new MemoryEngine({
      store: new InMemoryMemoryStore(),
      embedder: new NoopEmbedder(),
    })
    cleanups.push(() => memory.close())
    await memory.init()
    const runtime = new AgentRuntime({ brain: new Brain(), memory })
    cleanups.push(() => runtime.close())
    const { certPem, keyPem } = deriveRelayServerCertificate(
      generateRelayCommunicationToken(),
      'cw_workbench_test',
    )
    const server = createServer({ cert: certPem, key: keyPem })
    const listening = once(server, 'listening')
    server.listen(0, '127.0.0.1')
    await listening
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()))
          server.closeAllConnections()
        }),
    )
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('HTTPS fixture is not listening')
    const origin = `https://${fixtureHost}:${address.port}`
    const im = await createImRuntime({ dataDir, endpoints: [`${origin}/a2a`], name })
    cleanups.push(() => im.close())
    const app = createApp({
      config: loadConfig({ COWORKER_DATA_DIR: dataDir }),
      runtime,
      tokens: new CommunicationTokenRegistry({ primaryToken: '', explicit: false }),
      adminToken,
      im,
    })
    server.on('request', getRequestListener(app.fetch, { overrideGlobalObjects: false }))
    caByOrigin.set(origin, certPem)
    return { origin, im, adminToken }
  }
  try {
    const first = await startCoworker('first', 'fixture-admin-first')
    const second = await startCoworker('second', 'fixture-admin-second')
    const humanOptions = {
      databasePath: join(directory, 'im.sqlite'),
      credentials,
      credentialKey: 'test/human',
      publicEndpoint: 'https://dsh.example.test/a2a',
    }
    const human = await HumanImRuntime.start(humanOptions)
    cleanups.push(() => human.close())
    // Resolve the fixture names on loopback and trust only their generated certificates.
    // Keep SNI, certificate identity checks, bearer headers, methods and response status intact.
    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input))
      const ca = caByOrigin.get(url.origin)
      if (!ca || init?.redirect !== 'manual') throw new Error('Unexpected HTTPS fixture request')
      return new Promise<Response>((resolve, reject) => {
        const req = request(
          url,
          {
            ca,
            signal: init.signal ?? undefined,
            method: init.method,
            headers: Object.fromEntries(new Headers(init.headers)),
            lookup(_hostname, options, callback) {
              if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }])
              else callback(null, '127.0.0.1', 4)
            },
          },
          (response) => {
            const chunks: Buffer[] = []
            response.on('data', (chunk: Buffer) => chunks.push(chunk))
            response.on('error', reject)
            response.on('end', () =>
              resolve(
                new Response(Buffer.concat(chunks), {
                  status: response.statusCode,
                  headers: { 'content-type': response.headers['content-type'] ?? '' },
                }),
              ),
            )
          },
        )
        req.on('error', reject)
        req.end(typeof init.body === 'string' ? init.body : undefined)
      })
    })
    cleanups.push(() => {
      transport.mockRestore()
    })
    const open = (runtime: HumanImRuntime) =>
      new Workbench({ profileDirectory: directory, credentials, openIm: async () => runtime })
    const workbench = open(human)
    cleanups.push(() => workbench.close())
    const signal = AbortSignal.timeout(20_000)
    const added = (await workbench.call(
      'workbench.addInstance',
      { kind: 'remote', name: 'Second' },
      signal,
    )) as WorkbenchStatus
    const instanceId = added.createdInstanceId!
    await expect(
      workbench.call(
        'workbench.saveRemote',
        { url: first.origin, adminToken: second.adminToken },
        signal,
      ),
    ).rejects.toMatchObject({ code: 'admin_unauthorized' })
    const legacyKey = `coworker-im/remote-${createHash('sha256').update(directory).digest('hex')}`
    const legacyBinding = { origin: first.origin, adminToken: first.adminToken }
    records.set(legacyKey, { kind: 'grant', payload: legacyBinding })
    const legacy = (await workbench.call('workbench.status', {}, signal)) as WorkbenchStatus
    expect(legacy.remote).toMatchObject({ adminUrl: `${first.origin}/admin`, canPair: true })
    expect(legacy.remote).not.toHaveProperty('nodeId')
    await Promise.all([
      workbench.call('workbench.pair', { target: 'remote' }, signal),
      workbench.call(
        'workbench.saveRemote',
        { instanceId, url: second.origin, adminToken: second.adminToken },
        signal,
      ),
    ])
    const paired = (await workbench.call('workbench.status', {}, signal)) as WorkbenchStatus
    expect(paired.remote).toMatchObject({
      nodeId: first.im.publicIdentity.node_id,
      pairing: 'paired',
    })
    expect(paired.instances?.find((row) => row.id === instanceId)).toMatchObject({
      remote: { nodeId: second.im.publicIdentity.node_id, pairing: 'paired' },
    })
    expect(JSON.stringify(paired)).not.toContain('fixture-admin-')
    expect(records.get(legacyKey)).toMatchObject({
      kind: 'grant',
      payload: {
        ...legacyBinding,
        identity: { nodeId: first.im.publicIdentity.node_id, publicKey: expect.any(String) },
      },
    })
    const secondKey = `${legacyKey}/${instanceId}`
    expect(records.get(secondKey)).toMatchObject({
      kind: 'grant',
      payload: {
        origin: second.origin,
        adminToken: second.adminToken,
        identity: { nodeId: second.im.publicIdentity.node_id, publicKey: expect.any(String) },
      },
    })
    const pairedNodeIds = [first.im.publicIdentity.node_id, second.im.publicIdentity.node_id].sort()
    expect(
      human
        .listPeers()
        .map(({ nodeId }) => nodeId)
        .sort(),
    ).toEqual(pairedNodeIds)
    for (const remote of [first, second]) {
      expect(await remote.im.peers.list()).toMatchObject([{ node_id: human.identity().nodeId }])
    }
    await workbench.close()
    const originalNodeId = human.identity().nodeId
    await human.close()
    const restartedHuman = await HumanImRuntime.start(humanOptions)
    cleanups.push(() => restartedHuman.close())
    expect(restartedHuman.identity().nodeId).toBe(originalNodeId)
    expect(
      restartedHuman
        .listPeers()
        .map(({ nodeId }) => nodeId)
        .sort(),
    ).toEqual(pairedNodeIds)

    const reloaded = open(restartedHuman)
    cleanups.push(() => reloaded.close())
    const reloadedStatus = (await reloaded.call('workbench.status', {}, signal)) as WorkbenchStatus
    expect(reloadedStatus.remote).toMatchObject({
      nodeId: first.im.publicIdentity.node_id,
      savedPeer: true,
      pairing: 'idle',
    })
    expect(reloadedStatus.instances?.find((row) => row.id === instanceId)).toMatchObject({
      name: 'Second',
      remote: { nodeId: second.im.publicIdentity.node_id, savedPeer: true, pairing: 'idle' },
    })
    const savedBinding = records.get(legacyKey)!
    records.set(legacyKey, {
      kind: 'grant',
      payload: {
        ...legacyBinding,
        identity: {
          nodeId: first.im.publicIdentity.node_id,
          publicKey: second.im.publicIdentity.public_key,
        },
      },
    })
    const mismatched = (await reloaded.call('workbench.status', {}, signal)) as WorkbenchStatus
    expect(mismatched.remote).not.toHaveProperty('savedPeer')
    expect(mismatched.instances?.find((row) => row.id === instanceId)).toMatchObject({
      remote: { savedPeer: true },
    })
    records.set(legacyKey, savedBinding)
    const secondPaired = (await reloaded.call(
      'workbench.pair',
      { target: 'remote', instanceId },
      signal,
    )) as WorkbenchStatus
    expect(secondPaired.instances?.find((row) => row.id === instanceId)).toMatchObject({
      remote: { nodeId: second.im.publicIdentity.node_id, pairing: 'paired' },
    })
    await reloaded.call(
      'workbench.removeRemote',
      { instanceId, expected: { origin: second.origin, nodeId: second.im.publicIdentity.node_id } },
      signal,
    )
    const remaining = (await reloaded.call(
      'workbench.pair',
      { target: 'remote' },
      signal,
    )) as WorkbenchStatus
    expect(remaining.remote).toMatchObject({
      nodeId: first.im.publicIdentity.node_id,
      pairing: 'paired',
    })
    expect(remaining.instances?.find((row) => row.id === instanceId)).not.toHaveProperty('remote')
    await expect(
      reloaded.call('workbench.pair', { target: 'remote', instanceId }, signal),
    ).rejects.toMatchObject({ code: 'remote_unconfigured' })
    expect(
      restartedHuman
        .listPeers()
        .map(({ nodeId }) => nodeId)
        .sort(),
    ).toEqual(pairedNodeIds)
    expect(records.has(secondKey)).toBe(false)
    expect(records.get(legacyKey)).toMatchObject({ payload: legacyBinding })
    expect(await second.im.peers.list()).toMatchObject([{ node_id: originalNodeId }])
  } finally {
    for (const close of cleanups.reverse()) {
      try {
        await close()
      } catch (error) {
        cleanupErrors.push(error)
      }
    }
    await rm(directory, { recursive: true, force: true })
  }
  if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'HTTPS fixture cleanup failed')
}, 30_000)
