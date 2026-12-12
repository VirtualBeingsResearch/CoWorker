import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { Workbench, type WorkbenchAgents } from '../src/host/workbench/index.js'
import { WorkbenchError, type WorkbenchStatus } from '../src/host/workbench/contracts.js'
import { discoverLocalCoworkerEntry } from '../src/host/workbench/discovery.js'
import {
  startModelBridge,
  type WorkbenchLlm,
  type WorkbenchLlmChunk,
} from '../src/host/workbench/llm.js'
import {
  buildImA2aAgentCard,
  createImNodeIdentity,
  encodePairingBundle,
} from '@virtualbeings/im-proto/wire'
import type { HumanCredentials } from '../src/host/im/identity.js'
import { HumanImRuntime } from '../src/host/im/runtime.js'
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { apply as applySource } from '../src/index.js'
import { InstanceRegistry } from '../src/host/workbench/registry.js'
import { IM_ENDPOINT, IM_ROUTE, ROOM_DOWNLOAD_PATH, ROOM_UPLOAD_PATH } from '../src/wire.js'

const signal = new AbortController().signal
const cli = fileURLToPath(new URL('../../server/dist/cli.js', import.meta.url))
const testBundle = process.env['COWORKER_DSH_TEST_BUNDLE']

it.skipIf(!testBundle && !existsSync(cli))(
  'starts the built CoWorker CLI, performs mutual pairing and stops the owned process',
  async () => {
    if (testBundle) {
      const resolved = await discoverLocalCoworkerEntry({ pluginPackageDir: testBundle })
      expect(resolved).toBe(await realpath(path.join(testBundle, 'runtime', 'dist', 'cli.js')))
    }
    const profileDirectory = await mkdtemp(path.join(tmpdir(), 'coworker-workbench-local-'))
    const credentials = memoryCredentials()
    const runtime = await HumanImRuntime.start({
      credentials: memoryCredentials(),
      credentialKey: 'coworker/test-human',
      databasePath: path.join(profileDirectory, 'test.sqlite'),
    })
    const workbench = new Workbench({
      profileDirectory,
      credentials,
      openIm: async () => runtime,
      pluginPackageDir: testBundle ?? fileURLToPath(new URL('../', import.meta.url)),
      agents: { create: vi.fn(), get: () => undefined },
      llm: {
        listProviders: () => [{ id: 'test', name: 'Test' }],
        listModels: async () => [{ id: 'model', name: 'Model' }],
        async *stream() {
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    })
    const token = 'fake-local-admin-token'
    try {
      await expect(
        workbench.call('workbench.start', { adminToken: token }, signal),
      ).resolves.toMatchObject({ local: { state: 'running', pairing: 'setup_required' } })
      await expect(workbench.call('workbench.enableCommands', {}, signal)).rejects.toMatchObject({
        code: 'setup_required',
      })
      await workbench.call('workbench.stop', {}, signal)
      const overridesPath = path.join(
        profileDirectory,
        'coworker-workbench',
        'local',
        'admin_config.json',
      )
      const savedOverrides = {
        admin: { token: 'fixture-saved-admin-token' },
        api: { communication_token: 'fixture-saved-communication-token' },
      }
      await writeFile(overridesPath, JSON.stringify(savedOverrides), 'utf8')
      const status = await workbench.call(
        'workbench.start',
        { model: { provider: 'test', model: 'model' } },
        signal,
      )
      expect(status).toMatchObject({
        local: {
          state: 'running',
          pairing: 'paired',
          adminUrl: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/admin$/),
        },
      })
      expect(JSON.stringify(status)).not.toContain(token)
      if (testBundle) {
        const adminPage = await fetch((status as WorkbenchStatus).local.adminUrl!)
        expect(adminPage.status).toBe(200)
        expect(adminPage.headers.get('content-type')).toContain('text/html')
        expect(await adminPage.text()).toContain('/assets/')
      }
      expect(status).toMatchObject({ local: { commandBridge: { active: false, reviews: [] } } })
      await expect(workbench.call('workbench.enableCommands', {}, signal)).resolves.toMatchObject({
        local: { commandBridge: { active: true, reviews: [] } },
      })
      await expect(workbench.call('workbench.disableCommands', {}, signal)).resolves.toMatchObject({
        local: { commandBridge: { active: false, reviews: [] } },
      })
      const peers = runtime.listPeers()
      expect(peers).toHaveLength(1)
      expect(peers[0]?.actors).toContain('main')
      const adminPeers = new URL('/api/admin/im/peers', peers[0]?.endpoint)
      const response = await fetch(adminPeers, { headers: { authorization: `Bearer ${token}` } })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        peers: [expect.objectContaining({ node_id: runtime.identity().nodeId })],
      })
      expect(JSON.parse(await readFile(overridesPath, 'utf8'))).toMatchObject(savedOverrides)
      const second = (await workbench.call(
        'workbench.addInstance',
        { kind: 'local', name: 'Second local' },
        signal,
      )) as WorkbenchStatus
      const secondId = second.createdInstanceId!
      const otherStatus = (await workbench.call(
        'workbench.start',
        { instanceId: secondId, model: { provider: 'test', model: 'model' } },
        signal,
      )) as WorkbenchStatus
      const other = otherStatus.instances?.find((entry) => entry.id === secondId)
      expect(other).toMatchObject({ local: { state: 'running', pairing: 'paired' } })
      if (other?.kind !== 'local' || !other.local.adminUrl)
        throw new Error('Missing second local instance')
      expect(other.local.adminUrl).not.toBe((status as WorkbenchStatus).local.adminUrl)
      const readAdminToken = (adminUrl: string) =>
        workbench.call('workbench.localAdminToken', { instanceId: secondId, adminUrl }, signal)
      const secondToken = (await readAdminToken(other.local.adminUrl)) as string
      expect(secondToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(JSON.stringify(otherStatus)).not.toContain(secondToken)
      await expect(
        readAdminToken((status as WorkbenchStatus).local.adminUrl!),
      ).rejects.toMatchObject({
        code: 'local_unconfigured',
      })
      expect(runtime.listPeers().map((entry) => entry.nodeId)).toEqual(
        expect.arrayContaining([peers[0]?.nodeId]),
      )
      expect(new Set(runtime.listPeers().map((entry) => entry.nodeId)).size).toBe(2)
      const otherPeersUrl = new URL('/api/admin/im/peers', other.local.adminUrl)
      const adminRequest = (url: URL, adminToken: string) =>
        fetch(url, { headers: { authorization: `Bearer ${adminToken}` } })
      const [firstWithSecondToken, secondWithFirstToken, secondWithSecondToken] = await Promise.all(
        [
          adminRequest(adminPeers, secondToken),
          adminRequest(otherPeersUrl, token),
          adminRequest(otherPeersUrl, secondToken),
        ],
      )
      expect(firstWithSecondToken.status).toBe(403)
      expect(secondWithFirstToken.status).toBe(403)
      expect(secondWithSecondToken.status).toBe(200)
      const secondPeerList = await secondWithSecondToken.json()
      expect(secondPeerList).toMatchObject({
        peers: [expect.objectContaining({ node_id: runtime.identity().nodeId })],
      })
      const pairedNodeIds = runtime
        .listPeers()
        .map((entry) => entry.nodeId)
        .sort()
      await workbench.call('workbench.stop', { instanceId: secondId }, signal)
      await expect(fetch(other.local.adminUrl)).rejects.toThrow()
      expect((await fetch((status as WorkbenchStatus).local.adminUrl!)).status).toBe(200)

      const restarted = (await workbench.call(
        'workbench.start',
        { instanceId: secondId, model: { provider: 'test', model: 'model' } },
        signal,
      )) as WorkbenchStatus
      const restored = restarted.instances?.find((entry) => entry.id === secondId)
      expect(restored).toMatchObject({ local: { state: 'running', pairing: 'paired' } })
      if (restored?.kind !== 'local' || !restored.local.adminUrl)
        throw new Error('Missing restarted local instance')
      expect(
        runtime
          .listPeers()
          .map((entry) => entry.nodeId)
          .sort(),
      ).toEqual(pairedNodeIds)
      const restoredPeers = await adminRequest(
        new URL('/api/admin/im/peers', restored.local.adminUrl),
        secondToken,
      )
      expect(restoredPeers.status).toBe(200)
      expect(await restoredPeers.json()).toMatchObject({
        peers: [expect.objectContaining({ node_id: runtime.identity().nodeId })],
      })
      await workbench.call('workbench.stop', { instanceId: secondId }, signal)
      await expect(readAdminToken(restored.local.adminUrl)).rejects.toMatchObject({
        code: 'local_unconfigured',
      })
      const localKey = `coworker-im/local-admin-${createHash('sha256').update(profileDirectory).digest('hex')}`
      await expect(credentials.readRecord(`${localKey}/${secondId}`)).resolves.toEqual({
        kind: 'api-key',
        key: secondToken,
      })
      await workbench.call('workbench.removeInstance', { instanceId: secondId }, signal)
      await expect(credentials.readRecord(`${localKey}/${secondId}`)).resolves.toBeUndefined()
      await expect(credentials.readRecord(`${localKey}/local-default`)).resolves.toEqual({
        kind: 'api-key',
        key: token,
      })
      await expect(workbench.call('workbench.stop', {}, signal)).resolves.toMatchObject({
        local: { state: 'stopped', pairing: 'idle' },
      })
      await expect(fetch(adminPeers)).rejects.toThrow()
    } finally {
      try {
        await workbench.close()
        await runtime.close()
      } finally {
        await rm(profileDirectory, { recursive: true, force: true })
      }
    }
  },
  testBundle ? 180_000 : 40_000,
)

it.skipIf(!existsSync(cli)).each(['CoWorker', 'DSH'] as const)(
  'requires bilateral desktop-v2 approval to start a scoped text-only DSH Agent when %s accepts first',
  async (first) => {
    const profileDirectory = await mkdtemp(path.join(tmpdir(), 'coworker-workbench-approval-'))
    const runtime = await HumanImRuntime.start({
      credentials: memoryCredentials(),
      credentialKey: 'coworker/test-approval',
      databasePath: path.join(profileDirectory, 'test.sqlite'),
    })
    const prompt = 'Describe the shape of a maple leaf in one sentence.'
    const trigger = 'workbench-approval-regression-trigger'
    const model = { provider: 'test', model: 'model' }
    const peerConsent = Promise.withResolvers<void>()
    const seenResults: string[] = []
    let stage: 'discover' | 'request' | 'approve' | 'observe' = 'discover'
    let participantId: string | undefined
    let deliveredApprovalId: string | undefined
    type LiveAgent = NonNullable<ReturnType<WorkbenchAgents['get']>>
    type AgentScope = Parameters<Parameters<WorkbenchAgents['create']>[0]['setup']>[0]
    type Tools = NonNullable<ReturnType<AgentScope['get']>>
    const live = new Map<string, LiveAgent>()
    const guard = vi.fn<Tools['guard']>(() => () => {})
    const setExecutor = vi.fn<Tools['setExecutor']>(() => () => {})
    const followup = vi.fn<LiveAgent['followup']>()
    const dispose = vi.fn(async () => {
      live.clear()
    })
    const create = vi.fn<WorkbenchAgents['create']>(async ({ sessionId, setup }) => {
      setup({ get: () => ({ guard, setExecutor }) })
      const agent: LiveAgent = {
        id: sessionId,
        status: 'idle',
        session: { deriveMessages: () => [] },
        followup,
        cancel: vi.fn(),
      }
      live.set(sessionId, agent)
      return { agent, dispose }
    })
    function command(name: string, input: object): WorkbenchLlmChunk {
      return {
        type: 'tool-call-delta',
        index: 0,
        id: `approval-test-${stage}`,
        name,
        argumentsDelta: JSON.stringify(input),
      }
    }
    const workbench = new Workbench({
      profileDirectory,
      credentials: memoryCredentials(),
      openIm: async () => runtime,
      localEntryPoint: cli,
      agents: { create, get: (id) => live.get(id) },
      llm: {
        listProviders: () => [{ id: model.provider, name: 'Test' }],
        listModels: async () => [{ id: model.model, name: 'Model' }],
        async *stream({ messages, system, tools }) {
          const text = [
            system,
            ...messages.flatMap((message) =>
              message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])),
            ),
          ].join('\n')
          const available = (name: string) => tools?.some((tool) => tool.name === name)
          let call: WorkbenchLlmChunk | undefined
          if (stage === 'discover' && text.includes(trigger) && available('list_connections')) {
            call = command('list_connections', {})
            stage = 'request'
          } else if (stage === 'request' && available('communicate')) {
            const toolReplies = messages.flatMap((message) =>
              message.role === 'tool'
                ? message.content.flatMap((part) => (part.type === 'text' ? [part.text] : []))
                : [],
            )
            participantId = toolReplies.join('\n').match(/coworker-dsh:d:dsh:[\w.-]+/)?.[0]
            if (participantId) {
              call = command('communicate', {
                participant_id: participantId,
                extra: {
                  operation: 'start_local_agent',
                  prompt,
                  provider: 'ignored',
                  model: 'ignored',
                  cwd: path.dirname(profileDirectory),
                },
              })
              stage = 'approve'
            }
          } else if (stage === 'approve' && available('communicate')) {
            const approvalId = text.match(/"approval_id"\s*:\s*"([0-9a-f-]{36})"/i)?.[1]
            if (approvalId) {
              deliveredApprovalId = approvalId
              stage = 'observe'
              await peerConsent.promise
              call = command('communicate', {
                participant_id: participantId,
                extra: {
                  operation: 'resolve_request',
                  approval_id: approvalId,
                  decision: 'accept',
                },
              })
            }
          } else if (stage === 'observe') {
            seenResults.push(text)
          }
          if (call) yield call
          else yield { type: 'text-delta', index: 0, text: 'Acknowledged.' }
          yield { type: 'finish', reason: { kind: call ? 'tool-calls' : 'stop' } }
        },
      },
    })
    const status = async () =>
      (await workbench.call('workbench.status', {}, signal)) as WorkbenchStatus
    try {
      await expect(
        workbench.call(
          'workbench.start',
          { adminToken: 'fake-local-approval-token', model },
          signal,
        ),
      ).resolves.toMatchObject({ local: { state: 'running', pairing: 'paired' } })
      await expect(workbench.call('workbench.enableCommands', {}, signal)).resolves.toMatchObject({
        local: { commandBridge: { active: true } },
      })
      const peer = runtime.listPeers()[0]!
      await expect(runtime.sendDm(peer.nodeId, 'main', trigger)).resolves.toMatchObject({
        status: 'sent',
      })
      const review = await vi.waitFor(
        async () => {
          const pending = (await status()).local.commandBridge?.reviews[0]
          expect(pending).toMatchObject({
            operation: 'start_local_agent',
            prompt,
            ownerAccepted: false,
            peerAccepted: false,
          })
          expect(deliveredApprovalId).toBe(pending!.id)
          return pending!
        },
        { timeout: 12_000 },
      )
      expect(create).not.toHaveBeenCalled()
      expect(followup).not.toHaveBeenCalled()
      expect(await workbench.call('workbench.reviewCount', {}, signal)).toBe(1)
      const approveInDsh = () =>
        workbench.call('workbench.reviewCommand', { id: review.id, decision: 'accept' }, signal)
      if (first === 'DSH') await approveInDsh()
      else peerConsent.resolve()
      await vi.waitFor(
        async () =>
          expect((await status()).local.commandBridge?.reviews).toEqual([
            expect.objectContaining({
              id: review.id,
              ownerAccepted: first === 'DSH',
              peerAccepted: first === 'CoWorker',
            }),
          ]),
        { timeout: 8_000 },
      )
      expect(create).not.toHaveBeenCalled()
      expect(followup).not.toHaveBeenCalled()
      expect(await workbench.call('workbench.reviewCount', {}, signal)).toBe(
        first === 'DSH' ? 0 : 1,
      )
      if (first === 'DSH') peerConsent.resolve()
      else await approveInDsh()
      await vi.waitFor(() => expect(followup).toHaveBeenCalledTimes(1))
      expect(create).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          meta: { cwd: path.join(profileDirectory, 'coworker-workbench', 'local', 'workspace') },
          agentOptions: model,
          sessionId: expect.any(String),
        }),
      )
      expect(guard).toHaveBeenCalledTimes(1)
      expect(guard.mock.calls[0]?.[0]()).toEqual({ reason: 'workbench_tools_disabled' })
      expect(setExecutor).toHaveBeenCalledTimes(1)
      const executor = setExecutor.mock.calls[0]![0]
      expect(executor.describe()).toEqual({ schemas: [] })
      await expect(executor.execute()).rejects.toThrow('workbench_tools_disabled')
      expect(followup).toHaveBeenCalledWith(
        expect.objectContaining({
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: prompt }],
        }),
      )
      const sessionId = create.mock.calls[0]![0].sessionId
      await vi.waitFor(
        () => expect(seenResults.some((text) => text.includes(sessionId))).toBe(true),
        { timeout: 10_000 },
      )
      expect((await status()).local.commandBridge?.reviews).toEqual([])
      expect(await workbench.call('workbench.reviewCount', {}, signal)).toBe(0)
      await workbench.call('workbench.disableCommands', {}, signal)
      expect(dispose).toHaveBeenCalledTimes(1)
    } finally {
      peerConsent.resolve()
      try {
        await workbench.close()
      } finally {
        try {
          await runtime.close()
        } finally {
          await rm(profileDirectory, { recursive: true, force: true })
        }
      }
    }
  },
  60_000,
)

type Credential = Awaited<ReturnType<HumanCredentials['modifyRecord']>>
function memoryCredentials() {
  const records = new Map<string, NonNullable<Credential>>()
  return {
    async modifyRecord(key: string, update: (current: Credential) => Promise<Credential>) {
      const saved = (await update(records.get(key))) ?? records.get(key)
      if (saved) records.set(key, saved)
      return saved
    },
    async readRecord(key?: string) {
      return key === undefined ? records.values().next().value : records.get(key)
    },
    async deleteRecord(key: string) {
      records.delete(key)
    },
  }
}

it('keeps other instances manageable when one remote binding cannot be read', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'coworker-workbench-binding-read-'))
  const credentials = memoryCredentials()
  const workbench = new Workbench({
    profileDirectory: directory,
    credentials,
    openIm: async () => {
      throw new Error('IM unavailable')
    },
  })
  const key = `coworker-im/remote-${createHash('sha256').update(directory).digest('hex')}`
  const binding = { origin: 'https://coworker.example.test', adminToken: 'fake-token' }
  const readRecord = credentials.readRecord.bind(credentials)
  try {
    await credentials.modifyRecord(key, async () => ({ kind: 'grant', payload: binding }))
    const fault = vi.spyOn(credentials, 'readRecord').mockImplementation(async (id) => {
      if (id === key) throw new Error('Credential storage unavailable')
      return readRecord(id)
    })
    const [updated, added] = await Promise.all([
      workbench.call(
        'workbench.updateInstance',
        { instanceId: 'local-default', name: 'Local renamed' },
        signal,
      ),
      workbench.call('workbench.addInstance', { kind: 'remote', name: 'Second remote' }, signal),
    ])
    expect(updated).toMatchObject({
      instances: expect.arrayContaining([
        { id: 'local-default', kind: 'local', name: 'Local renamed', local: expect.any(Object) },
        { id: 'remote-default', kind: 'remote', name: 'Remote CoWorker', bindingUnavailable: true },
      ]),
    })
    const addedId = (added as WorkbenchStatus).createdInstanceId
    expect(addedId).toBeDefined()
    await expect(
      workbench.call('workbench.removeInstance', { instanceId: addedId }, signal),
    ).resolves.toMatchObject({
      instances: expect.arrayContaining([
        expect.objectContaining({ id: 'remote-default', bindingUnavailable: true }),
      ]),
    })
    expect((await readRecord(key))?.kind).toBe('grant')
    fault.mockRestore()
    await expect(workbench.call('workbench.status', {}, signal)).resolves.toMatchObject({
      remote: { adminUrl: `${binding.origin}/admin` },
      instances: expect.arrayContaining([
        expect.objectContaining({ id: 'local-default', name: 'Local renamed' }),
        {
          id: 'remote-default',
          kind: 'remote',
          name: 'Remote CoWorker',
          remote: expect.objectContaining({ adminUrl: `${binding.origin}/admin` }),
        },
      ]),
    })
  } finally {
    await workbench.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('stores an authenticated remote binding without exposing the token or claiming loopback pairing', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'coworker-workbench-test-'))
  const credentials = memoryCredentials()
  const local = {
    nodeId: 'local',
    actorId: 'default',
    endpoint: 'http://127.0.0.1:4000/a2a',
    pairingCode: 'local-code',
  }
  const addPairing = vi.fn()
  const workbench = new Workbench({
    profileDirectory: directory,
    credentials,
    openIm: async () => ({ identity: () => local, addPairing, hasPeerIdentity: () => false }),
  })
  const endpoint = 'https://coworker.example.test'
  const token = 'fake-owner-token'
  const remote = await createImNodeIdentity({ actors: ['main'] })
  const code = await encodePairingBundle(
    await buildImA2aAgentCard({ identity: remote, name: 'remote', url: `${endpoint}/a2a` }),
  )
  const request = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json({ pairing_code: code }))
  try {
    await expect(
      workbench.call(
        'workbench.saveRemote',
        { url: 'http://coworker.example.test', adminToken: token },
        signal,
      ),
    ).rejects.toMatchObject({ code: 'remote_url_invalid' })
    expect(request).not.toHaveBeenCalled()
    const legacyKey = `coworker-im/remote-${createHash('sha256').update(directory).digest('hex')}`
    await credentials.modifyRecord(legacyKey, async () => ({
      kind: 'grant',
      payload: { origin: endpoint, adminToken: token },
    }))
    await expect(workbench.call('workbench.status', {}, signal)).resolves.toMatchObject({
      remote: { adminUrl: `${endpoint}/admin` },
    })
    expect(request).not.toHaveBeenCalled()
    await workbench.call('workbench.pair', { target: 'remote' }, signal)
    await expect(credentials.readRecord(legacyKey)).resolves.toMatchObject({
      payload: { adminToken: token, identity: { nodeId: remote.node_id } },
    })
    request.mockClear()
    const status = await workbench.call(
      'workbench.saveRemote',
      { url: endpoint, adminToken: token },
      signal,
    )
    expect(status).toMatchObject({
      remote: {
        adminUrl: `${endpoint}/admin`,
        pairing: 'pairing_unreachable',
        nodeId: remote.node_id,
      },
    })
    expect(JSON.stringify(status)).not.toContain(token)
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith(
      new URL(`${endpoint}/api/admin/im/pairing`),
      expect.objectContaining({
        method: 'GET',
        redirect: 'manual',
        headers: { authorization: `Bearer ${token}` },
      }),
    )
    expect(addPairing).not.toHaveBeenCalled()
    await expect(credentials.readRecord()).resolves.toMatchObject({
      kind: 'grant',
      payload: {
        origin: endpoint,
        adminToken: token,
        identity: { nodeId: remote.node_id, publicKey: remote.public_key },
      },
    })
    const replacementUrl = 'https://other-coworker.example.test'
    await expect(
      workbench.call('workbench.saveRemote', { url: replacementUrl, adminToken: token }, signal),
    ).rejects.toMatchObject({ code: 'remote_identity_changed' })
    expect(request).toHaveBeenCalledTimes(1)
    const updatedToken = `${token}-updated`
    await workbench.call(
      'workbench.saveRemote',
      { url: endpoint, adminToken: updatedToken },
      signal,
    )
    const differentIdentity = await createImNodeIdentity({ actors: ['main'] })
    const differentCode = await encodePairingBundle(
      await buildImA2aAgentCard({
        identity: differentIdentity,
        name: 'changed identity',
        url: `${endpoint}/a2a`,
      }),
    )
    request.mockImplementation(async () => Response.json({ pairing_code: differentCode }))
    await expect(
      workbench.call('workbench.saveRemote', { url: endpoint, adminToken: token }, signal),
    ).rejects.toMatchObject({ code: 'remote_identity_changed' })
    await expect(
      workbench.call('workbench.pair', { target: 'remote' }, signal),
    ).rejects.toMatchObject({ code: 'remote_identity_changed' })
    expect(addPairing).not.toHaveBeenCalled()
    await expect(credentials.readRecord()).resolves.toMatchObject({
      payload: { adminToken: updatedToken, identity: { nodeId: remote.node_id } },
    })
    const added = (await workbench.call(
      'workbench.addInstance',
      { kind: 'remote', name: 'Remote second' },
      signal,
    )) as WorkbenchStatus
    const second = added.instances!.find((row) => row.name === 'Remote second')!.id
    expect(added.createdInstanceId).toBe(second)
    const secondEndpoint = 'https://second.example.test'
    const secondToken = 'fake-owner-token-second'
    const secondIdentity = await createImNodeIdentity({ actors: ['main'] })
    const secondCode = await encodePairingBundle(
      await buildImA2aAgentCard({
        identity: secondIdentity,
        name: 'second',
        url: `${secondEndpoint}/a2a`,
      }),
    )
    request.mockImplementation(async (url) =>
      Response.json({ pairing_code: String(url).startsWith(secondEndpoint) ? secondCode : code }),
    )
    const combined = await workbench.call(
      'workbench.saveRemote',
      { instanceId: second, url: secondEndpoint, adminToken: secondToken },
      signal,
    )
    expect(combined).toMatchObject({
      remote: { adminUrl: `${endpoint}/admin` },
      instances: expect.arrayContaining([
        expect.objectContaining({
          id: second,
          remote: expect.objectContaining({ adminUrl: `${secondEndpoint}/admin` }),
        }),
      ]),
    })
    expect(JSON.stringify(combined)).not.toContain(secondToken)
    const secondKey = `${legacyKey}/${second}`
    const savedSecond = await credentials.readRecord(secondKey)
    expect(savedSecond).toMatchObject({ payload: { adminToken: secondToken } })
    const removeSecond = () =>
      workbench.call('workbench.removeInstance', { instanceId: second }, signal)
    const erase = vi.spyOn(credentials, 'deleteRecord')
    try {
      const persist = vi
        .spyOn(InstanceRegistry.prototype, 'remove')
        .mockRejectedValueOnce(new WorkbenchError('unavailable'))
      try {
        await expect(removeSecond()).rejects.toMatchObject({ code: 'unavailable' })
        expect(erase).not.toHaveBeenCalled()
        await expect(credentials.readRecord(secondKey)).resolves.toEqual(savedSecond)
      } finally {
        persist.mockRestore()
      }
      erase.mockRejectedValueOnce(new Error('Credentials temporarily unavailable'))
      await expect(removeSecond()).rejects.toMatchObject({ code: 'unavailable' })
      expect(erase).toHaveBeenCalledWith(secondKey)
      await expect(credentials.readRecord(secondKey)).resolves.toEqual(savedSecond)
      await expect(workbench.call('workbench.status', {}, signal)).resolves.toMatchObject({
        instances: expect.arrayContaining([
          expect.objectContaining({
            id: second,
            remote: expect.objectContaining({ adminUrl: `${secondEndpoint}/admin` }),
          }),
        ]),
      })
    } finally {
      erase.mockRestore()
    }
    await expect(removeSecond()).resolves.toMatchObject({
      instances: expect.not.arrayContaining([expect.objectContaining({ id: second })]),
    })
    await expect(credentials.readRecord(secondKey)).resolves.toBeUndefined()
    expect(await credentials.readRecord()).toMatchObject({
      payload: { origin: endpoint, adminToken: updatedToken },
    })
    await expect(
      workbench.call(
        'workbench.removeRemote',
        { expected: { origin: replacementUrl, nodeId: remote.node_id } },
        signal,
      ),
    ).rejects.toMatchObject({ code: 'remote_binding_changed' })
    await expect(credentials.readRecord(legacyKey)).resolves.toMatchObject({
      payload: { adminToken: updatedToken },
    })
    await workbench.call(
      'workbench.removeRemote',
      { expected: { origin: endpoint, nodeId: remote.node_id } },
      signal,
    )
    await expect(credentials.readRecord()).resolves.toBeUndefined()
    await expect(workbench.call('workbench.status', {}, signal)).resolves.not.toHaveProperty(
      'remote',
    )
  } finally {
    request.mockRestore()
    await workbench.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it.skipIf(!existsSync(cli))(
  'manages two local children independently and retains their registry on reload',
  async () => {
    const profileDirectory = await mkdtemp(path.join(tmpdir(), 'coworker-workbench-multiple-'))
    const credentials = memoryCredentials()
    const runtime = await HumanImRuntime.start({
      credentials: memoryCredentials(),
      credentialKey: 'coworker/multiple',
      databasePath: path.join(profileDirectory, 'im.sqlite'),
    })
    const options = {
      profileDirectory,
      credentials,
      openIm: async () => runtime,
      localEntryPoint: cli,
    }
    const workbench = new Workbench(options)
    const call = (action: string, payload: object = {}) =>
      workbench.call(`workbench.${action}`, payload, signal) as Promise<WorkbenchStatus>
    let reopened: Workbench | undefined
    try {
      const created = await call('addInstance', { kind: 'local', name: 'Second' })
      const second = created.instances!.find((row) => row.name === 'Second')!.id
      await Promise.all([
        call('start', { instanceId: 'local-default', adminToken: 'first-fake-admin-token' }),
        call('start', { instanceId: second, adminToken: 'second-fake-admin-token' }),
      ])
      const status = await call('status')
      const first = status.local.adminUrl!
      const other = status.instances!.find((row) => row.id === second)
      if (other?.kind !== 'local') throw new Error('Missing second local instance')
      const secondUrl = other.local.adminUrl!
      expect(first).not.toBe(secondUrl)
      expect(other.local.state).toBe('running')
      await expect(call('removeInstance', { instanceId: second })).rejects.toMatchObject({
        code: 'local_busy',
      })
      await call('stop', { instanceId: 'local-default' })
      await expect(fetch(first)).rejects.toThrow()
      expect((await fetch(secondUrl)).status).toBe(200)
      await workbench.close()
      reopened = new Workbench(options)
      expect(await reopened.call('workbench.status', {}, signal)).toMatchObject({
        instances: expect.arrayContaining([
          {
            id: second,
            name: 'Second',
            kind: 'local',
            local: expect.objectContaining({ state: 'stopped' }),
          },
        ]),
      })
    } finally {
      await reopened?.close()
      await workbench.close()
      await runtime.close()
      await rm(profileDirectory, { recursive: true, force: true })
    }
  },
  60_000,
)

it.skipIf(!testBundle && !existsSync(cli))(
  'restores two local IM pairings and generated Admin tokens after Host plugin disposal',
  async () => {
    const profileDirectory = await mkdtemp(path.join(tmpdir(), 'coworker-workbench-dispose-'))
    const credentials = memoryCredentials()
    let dispose: (() => Promise<void>) | undefined
    const browser = { id: 'browser', principal: { kind: 'owner' } }
    const routes = new Map<string, (request: Request) => Promise<Response>>()
    const attach = async () => {
      const apply: typeof applySource = testBundle
        ? (await import(pathToFileURL(path.join(testBundle, 'dist', 'index.js')).href)).apply
        : applySource
      apply({
        profileContext: { dir: profileDirectory },
        credentials,
        get: () => ({
          listProviders: () => [{ id: 'test', name: 'Test' }],
          listModels: async () => [{ id: 'model', name: 'Model' }],
          async *stream(): AsyncGenerator<WorkbenchLlmChunk> {
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
          create: vi.fn(),
          get: () => undefined,
        }),
        connection: {
          browserPeer: browser,
          admit: () => ({ peer: browser }),
          fetch: {
            register(route) {
              if (routes.has(route.path)) throw new Error(`Duplicate fixture route: ${route.path}`)
              routes.set(route.path, route.fetch)
              return async () => {
                routes.delete(route.path)
              }
            },
          },
        },
        effect(setup) {
          dispose = setup()
        },
      })
    }
    const call = async <T = unknown>(method: string, payload = {}): Promise<T> => {
      const handler = routes.get(IM_ROUTE)
      if (!handler) throw new Error('Missing fixture IM route')
      const response = await handler(
        new Request(`http://127.0.0.1${IM_ROUTE}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'client-request',
            rpcId: 'fixture',
            method: IM_ENDPOINT,
            payload: { method, payload },
          }),
        }),
      )
      expect(response.status).toBe(200)
      const envelope = (await response.json()) as { result: { value: T } }
      expect(envelope).toMatchObject({
        type: 'server-response',
        rpcId: 'fixture',
        result: { ok: true },
      })
      return envelope.result.value
    }
    async function phase<T>(name: string, run: () => Promise<T>): Promise<T> {
      if (!testBundle) return run()
      const began = performance.now()
      console.info(`[standalone] ${name}: started`)
      try {
        const result = await run()
        console.info(
          `[standalone] ${name}: completed in ${Math.round(performance.now() - began)} ms`,
        )
        return result
      } catch (error) {
        console.info(
          `[standalone] ${name}: failed after ${Math.round(performance.now() - began)} ms`,
        )
        throw error
      }
    }
    try {
      await phase('load plugin host', attach)
      expect([...routes.keys()].sort()).toEqual(
        [IM_ROUTE, ROOM_DOWNLOAD_PATH, ROOM_UPLOAD_PATH].sort(),
      )
      const identity = await call<{ nodeId: string }>('identity')
      const added: WorkbenchStatus = await call('workbench.addInstance', {
        kind: 'local',
        name: 'Second',
      })
      const secondId = added.createdInstanceId
      expect(secondId).toBeTruthy()
      const instanceIds = ['local-default', secondId!]
      const startBoth = async () => {
        for (const instanceId of instanceIds) {
          await call('workbench.start', {
            instanceId,
            model: { provider: 'test', model: 'model' },
            background: true,
          })
        }
        return vi.waitFor(
          async () => {
            const status: WorkbenchStatus = await call('workbench.status')
            const locals = status.instances?.filter((row) => row.kind === 'local') ?? []
            expect(locals.map(({ id, local }) => [id, local.state, local.pairing])).toEqual(
              instanceIds.map((id) => [id, 'running', 'paired']),
            )
            if (testBundle) {
              expect(locals.map(({ local }) => local.entrySource)).toEqual(['bundled', 'bundled'])
            }
            const urls = locals.map(({ local }) => local.adminUrl!)
            expect(new Set(urls).size).toBe(2)
            return urls
          },
          { timeout: 120_000, interval: 100 },
        )
      }
      const tokensFor = (urls: string[]) =>
        Promise.all(
          urls.map((adminUrl, index) =>
            call<string>('workbench.localAdminToken', { instanceId: instanceIds[index], adminUrl }),
          ),
        )
      const pairedPeers = () => call<{ nodeId: string; endpoint: string }[]>('listPeers')
      const childUrls = await phase('prepare runtime, start and pair two children', startBoth)
      const tokens = await tokensFor(childUrls)
      expect(new Set(tokens).size).toBe(2)
      expect(tokens).toEqual(instanceIds.map(() => expect.stringMatching(/^[A-Za-z0-9_-]{43}$/)))
      const before = await pairedPeers()
      expect(before.map(({ endpoint }) => new URL(endpoint).origin).sort()).toEqual(
        childUrls.map((url) => new URL(url).origin).sort(),
      )
      const root = path.join(profileDirectory, 'coworker-workbench')
      if (testBundle)
        expect((await readdir(root)).filter((name) => name.startsWith('runtime-'))).toHaveLength(1)
      expect(dispose).toBeTypeOf('function')
      await phase('dispose host and stop both children', dispose!)
      dispose = undefined
      expect(routes.size).toBe(0)
      for (const url of childUrls) await expect(fetch(url)).rejects.toThrow()
      expect((await readdir(root)).filter((name) => name.startsWith('runtime-'))).toEqual([])
      await phase('reload plugin host', attach)
      expect(await call('identity')).toEqual(identity)
      const reopened: WorkbenchStatus = await call('workbench.status')
      expect(
        reopened.instances
          ?.filter((row) => row.kind === 'local')
          .map(({ id, local }) => ({ id, state: local.state })),
      ).toEqual(instanceIds.map((id) => ({ id, state: 'stopped' })))
      expect(await pairedPeers()).toEqual(before)
      const restartedUrls = await phase(
        'prepare runtime again, restart and re-pair children',
        startBoth,
      )
      expect(await tokensFor(restartedUrls)).toEqual(tokens)
      const after = await pairedPeers()
      expect(after.map(({ nodeId }) => nodeId).sort()).toEqual(
        before.map(({ nodeId }) => nodeId).sort(),
      )
      for (const [index, url] of restartedUrls.entries()) {
        const peer = before.find(
          ({ endpoint }) => new URL(endpoint).origin === new URL(childUrls[index]!).origin,
        )
        expect(after).toContainEqual(
          expect.objectContaining({
            nodeId: peer?.nodeId,
            endpoint: `${new URL(url).origin}/a2a`,
          }),
        )
        const response = await fetch(new URL('/api/admin/im/peers', url), {
          headers: { authorization: `Bearer ${tokens[index]}` },
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({
          peers: [expect.objectContaining({ node_id: identity.nodeId })],
        })
      }
      const stopped: WorkbenchStatus = await call('workbench.stop', { instanceId: secondId })
      expect(stopped.local).toMatchObject({ state: 'running', adminUrl: restartedUrls[0] })
      expect(stopped.instances?.find(({ id }) => id === secondId)).toMatchObject({
        local: { state: 'stopped' },
      })
      await expect(fetch(restartedUrls[1]!)).rejects.toThrow()
      const remaining = await fetch(new URL('/api/admin/im/peers', restartedUrls[0]!), {
        headers: { authorization: `Bearer ${tokens[0]}` },
      })
      expect(remaining.status).toBe(200)
      expect(await remaining.json()).toMatchObject({
        peers: [expect.objectContaining({ node_id: identity.nodeId })],
      })
      expect(await pairedPeers()).toEqual(after)
    } finally {
      try {
        await dispose?.()
      } finally {
        await rm(profileDirectory, { recursive: true, force: true })
      }
    }
  },
  180_000,
)

it.skipIf(!existsSync(cli))(
  'continues an accepted background start after the browser request is aborted',
  async () => {
    const profileDirectory = await mkdtemp(path.join(tmpdir(), 'coworker-background-start-'))
    const runtime = await HumanImRuntime.start({
      credentials: memoryCredentials(),
      credentialKey: 'coworker/start',
      databasePath: path.join(profileDirectory, 'im.sqlite'),
    })
    const workbench = new Workbench({
      profileDirectory,
      credentials: memoryCredentials(),
      openIm: async () => runtime,
      localEntryPoint: cli,
    })
    const request = new AbortController()
    try {
      const accepted = await workbench.call(
        'workbench.start',
        { adminToken: 'fake-admin-token-background', background: true },
        request.signal,
      )
      expect(accepted).toMatchObject({ local: { state: 'starting' } })
      request.abort()
      await vi.waitFor(
        async () => {
          expect(await workbench.call('workbench.status', {}, signal)).toMatchObject({
            local: { state: 'running', pairing: 'setup_required' },
          })
        },
        { timeout: 30_000, interval: 100 },
      )
      await workbench.call('workbench.stop', {}, signal)
      expect(await workbench.call('workbench.status', {}, signal)).toMatchObject({
        local: { state: 'stopped' },
      })
      await workbench.call(
        'workbench.start',
        {
          adminToken: 'fake-admin-token-background',
          background: true,
          model: { provider: 'missing', model: 'missing' },
        },
        signal,
      )
      await vi.waitFor(async () => {
        expect(await workbench.call('workbench.status', {}, signal)).toMatchObject({
          local: { state: 'failed', failure: 'model_unavailable' },
        })
      })
      await workbench.call(
        'workbench.start',
        { adminToken: 'fake-admin-token-background', background: true },
        signal,
      )
      await workbench.call('workbench.stop', {}, signal)
      expect(await workbench.call('workbench.status', {}, signal)).toMatchObject({
        local: { state: 'stopped' },
      })
    } finally {
      await workbench.close()
      await runtime.close()
      await rm(profileDirectory, { recursive: true, force: true })
    }
  },
  60_000,
)

it('pins the local authenticated model bridge to its selected model and streams tool calls', async () => {
  const stream = vi.fn<WorkbenchLlm['stream']>(async function* () {
    yield { type: 'text-delta', index: 0, text: 'hello' }
    yield {
      type: 'tool-call-delta',
      index: 1,
      id: 'call_a',
      name: 'lookup',
      argumentsDelta: '{"id":1}',
    }
    yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 3 } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  })
  const bridge = await startModelBridge(
    { stream, listProviders: () => [], listModels: async () => [] },
    { provider: 'configured-provider', model: 'selected-model' },
  )
  try {
    const route = `${bridge.url}/chat/completions`
    const request = (model: string, token: string, settings: object = {}) =>
      fetch(route, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'hello' }],
          ...settings,
        }),
      })
    expect((await request('dsh-workbench', 'fake')).status).toBe(401)
    expect((await request('arbitrary-other-model', bridge.token)).status).toBe(400)
    expect(stream).not.toHaveBeenCalled()
    const result = await request('dsh-workbench', bridge.token, {
      stream: true,
      stream_options: { include_usage: true },
    })
    expect(result.status).toBe(200)
    const sse = await result.text()
    expect(sse).toContain('"name":"lookup"')
    expect(sse).toContain('"finish_reason":"tool_calls"')
    expect(sse).toContain('"total_tokens":5')
    expect(sse).toContain('data: [DONE]')
    expect(stream).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'configured-provider',
        model: 'selected-model',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      }),
    )
  } finally {
    await bridge.close()
  }
})
