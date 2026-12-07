import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { Workbench } from '../src/host/workbench/index.js'
import { startModelBridge, type WorkbenchLlm } from '../src/host/workbench/llm.js'
import {
  buildImA2aAgentCard,
  createImNodeIdentity,
  encodePairingBundle,
} from '@virtualbeings/im-proto/wire'
import type { HumanCredentials } from '../src/host/im/identity.js'
import { HumanImRuntime } from '../src/host/im/runtime.js'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const signal = new AbortController().signal
const cli = fileURLToPath(new URL('../../server/dist/cli.js', import.meta.url))

it.skipIf(!existsSync(cli))(
  'starts the built CoWorker CLI, performs mutual pairing and stops the owned process',
  async () => {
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
      localEntryPoint: cli,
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
      const status = await workbench.call(
        'workbench.start',
        { adminToken: token, model: { provider: 'test', model: 'model' } },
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
  40_000,
)

type Credential = Awaited<ReturnType<HumanCredentials['modifyRecord']>>
function memoryCredentials() {
  let saved: Credential
  return {
    async modifyRecord(_key: string, update: (current: Credential) => Promise<Credential>) {
      saved = (await update(saved)) ?? saved
      return saved
    },
    async readRecord() {
      return saved
    },
    async deleteRecord() {
      saved = undefined
    },
  }
}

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
    openIm: async () => ({ identity: () => local, addPairing }),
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
    const status = await workbench.call(
      'workbench.saveRemote',
      { url: endpoint, adminToken: token },
      signal,
    )
    expect(status).toMatchObject({
      remote: { adminUrl: `${endpoint}/admin`, pairing: 'pairing_unreachable' },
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
      payload: { origin: endpoint, adminToken: token },
    })
    await workbench.call('workbench.removeRemote', {}, signal)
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
