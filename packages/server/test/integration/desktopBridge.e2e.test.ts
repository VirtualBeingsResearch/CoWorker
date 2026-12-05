import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { serve } from '@hono/node-server'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket, { type RawData } from 'ws'
import { ChannelRegistry, DesktopDispatcher, DetailStore } from '@coworker/channels'
import {
  AgentRuntime,
  Brain,
  CommunicationTokenRegistry,
  Identity,
  loadConfig,
  MockLLMProvider,
  SystemPromptBuilder,
  ToolRegistry,
} from '@coworker/core'
import { MemoryEngine, NoopEmbedder, InMemoryMemoryStore } from '@coworker/memory'
import { defaultWorkbenchDetailDir } from '../../src/adminConfigSnapshot.js'
import { createApp } from '../../src/app.js'
import { StreamChannelAdapter, StreamHub } from '../../src/streamHub.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

function nextWsFrame(ws: WebSocket, timeoutMs = 2_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage)
      reject(new Error('timed out waiting for an outbound frame'))
    }, timeoutMs)
    const onMessage = (buf: RawData): void => {
      clearTimeout(timer)
      ws.off('message', onMessage)
      resolve(JSON.parse(buf.toString('utf8')) as Record<string, unknown>)
    }
    ws.on('message', onMessage)
  })
}

describe('E2E: Workbench RPC over HTTP + WebSocket', () => {
  it('registers coworker-dsh, lists connections without a snapshot, resolves inline commands, falls back to the inbox, fast-fails disconnects, and rejects the legacy kind', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-e2e-workbench-'))
    const cfg = loadConfig({ COWORKER_DATA_DIR: tmp, COWORKER_PROFILE: 'desktop' })
    const store = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))

    const runtime = new AgentRuntime({
      brain,
      memory,
      tools: new ToolRegistry(),
      systemPromptBuilder: new SystemPromptBuilder({
        identity: new Identity(path.join(tmp, 'id')),
      }),
      idleSleepSeconds: 0.05,
      setupMode: false,
    })

    const enqueued: string[] = []
    const origEnqueue = runtime.enqueue.bind(runtime)
    runtime.enqueue = (evt) => {
      enqueued.push(evt.content)
      return origEnqueue(evt)
    }

    const tokens = new CommunicationTokenRegistry({ primaryToken: 'bridge-tok', explicit: true })
    const streamHub = new StreamHub({
      registrationsPath: path.join(tmp, 'communicate_registrations.json'),
    })
    const desktopDispatcher = new DesktopDispatcher(
      new DetailStore(defaultWorkbenchDetailDir(tmp)),
      {
        onCommandResult: (evt) =>
          streamHub.resolveCommandWaiter(evt.request_id, evt.participant_id, evt.rendered, evt.ok),
      },
    )
    const channels = new ChannelRegistry()
    // A short quick wait keeps the timeout/fast-fail assertions quick while the
    // inline-resolution path still runs through the real waiter.
    const adapter = new StreamChannelAdapter(streamHub, tmp, { quickWaitMs: 150 })
    channels.register(adapter)

    const app = createApp({
      config: cfg,
      runtime,
      tokens,
      streamHub,
      desktopDispatcher,
      channels,
    })
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve) => server.once('listening', () => resolve()))
    const { port } = server.address() as AddressInfo
    streamHub.attach(server as unknown as Server, { tokens })

    cleanups.push(async () => {
      streamHub.closeAll()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      runtime.close()
      await memory.close()
      rmSync(tmp, { recursive: true, force: true })
    })

    const baseUrl = `http://127.0.0.1:${port}`
    const auth = { authorization: 'Bearer bridge-tok', 'content-type': 'application/json' }

    // 1. The retired legacy registration kind is rejected with the updated notice.
    const legacyRes = await fetch(`${baseUrl}/api/communicate/register`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        kind: 'coworker-desktop',
        client_id: 'desk-legacy',
        metadata: { protocol_versions: [2] },
      }),
    })
    expect(legacyRes.status).toBe(422)
    const legacyBody = (await legacyRes.json()) as { detail?: string }
    expect(String(legacyBody.detail)).toContain('coworker-dsh')
    expect(streamHub.registrationRecords()).toHaveLength(0)

    // 1b. Outdated v1-only DSH plugins are rejected at registration time.
    const outdatedProtoRes = await fetch(`${baseUrl}/api/communicate/register`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        kind: 'coworker-dsh',
        client_id: 'desk-e2e-v1:dsh:standard',
        metadata: { protocol_versions: [1], actor_id: 'dsh:standard' },
      }),
    })
    expect(outdatedProtoRes.status).toBe(422)
    expect(streamHub.registrationRecords()).toHaveLength(0)

    // 2. Register a coworker-dsh client with its actor metadata on protocol v2.
    const regRes = await fetch(`${baseUrl}/api/communicate/register`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        kind: 'coworker-dsh',
        client_id: 'desk-e2e-1:dsh:standard',
        display_name: 'E2E Workbench',
        metadata: { protocol_versions: [2], actor_id: 'dsh:standard' },
      }),
    })
    expect(regRes.status).toBe(200)
    const regJson = (await regRes.json()) as {
      participant_id: string
      registration_id: string
      negotiated_protocol_version: number
    }
    expect(regJson.negotiated_protocol_version).toBe(2)
    expect(regJson.participant_id.startsWith('coworker-dsh:')).toBe(true)

    // 3. Connect the WebSocket.
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/${encodeURIComponent(regJson.participant_id)}?token=bridge-tok`,
    )
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })

    // 4. Connections are readable with no actor snapshot at all.
    const connections = adapter.listConnections()
    const listed = connections.find((item) => item.participant_id === regJson.participant_id)
    expect(listed).toMatchObject({
      channel: 'desktop',
      kind: 'desktop:actor:dsh:standard',
      display_name: 'E2E Workbench',
      active: true,
    })

    const postCommandResult = async (
      requestId: string,
      payload: Record<string, unknown>,
      messageId: string,
    ): Promise<Response> =>
      fetch(`${baseUrl}/messages`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          sender_id: regJson.participant_id,
          protocol_version: 2,
          message_id: messageId,
          type: 'desktop.command.result',
          payload: { request_id: requestId, ...payload },
        }),
      })

    // 5. Inline RPC: list_conversations comes back from the same communicate call.
    const inlinePromise = adapter.send({
      participant_id: regJson.participant_id,
      conversation_id: 'session-1',
      content: 'list conversations',
      extra: { operation: 'list_conversations' },
    })
    const inlineFrame = await nextWsFrame(ws)
    const inlineRequestId = String(
      (inlineFrame['extra'] as Record<string, unknown>)['request_id'] ?? '',
    )
    expect(inlineRequestId.startsWith('req_')).toBe(true)
    const inlineResult = await postCommandResult(
      inlineRequestId,
      {
        ok: true,
        total: 1,
        conversations: [
          {
            conversation_id: 'session-1',
            title: 'Workbench thread',
            project_id: 'alpha',
            path: 'C:/work/alpha',
            mode: 'standard',
            live: true,
            updated_at: '2026-01-02T03:04:05.000Z',
          },
        ],
      },
      'cmd-inline-1',
    )
    expect(inlineResult.status).toBe(200)
    const inlineRendered = await inlinePromise
    expect(inlineRendered).toContain('CoWorker 工作台会话（1/1）：')
    expect(inlineRendered).toContain('session-1 · Workbench thread')
    expect(inlineRendered).toContain('project_id=alpha')
    // The synchronous waiter consumed it, so the inbox receives no duplicate.
    expect(enqueued).toHaveLength(0)

    // 6. Timeout: a slow command returns the async notice, then the late result
    // lands in the agent inbox.
    const latePromise = adapter.send({
      participant_id: regJson.participant_id,
      conversation_id: 'session-1',
      content: 'status',
      extra: { operation: 'status' },
    })
    const lateFrame = await nextWsFrame(ws)
    const lateRequestId = String(
      (lateFrame['extra'] as Record<string, unknown>)['request_id'] ?? '',
    )
    const pendingText = await latePromise
    expect(pendingText).toContain('工作台命令已发送')
    expect(pendingText).toContain('operation=status')
    expect(pendingText).toContain(lateRequestId)
    expect(enqueued).toHaveLength(0)

    const lateResult = await postCommandResult(
      lateRequestId,
      { ok: true, status: { online: true, live_session_count: 1 } },
      'cmd-late-1',
    )
    expect(lateResult.status).toBe(200)
    expect(enqueued).toHaveLength(1)
    expect(enqueued[0]).toContain('CoWorker 工作台异步结果')
    expect(enqueued[0]).toContain(lateRequestId)
    expect(enqueued[0]).toContain('CoWorker 工作台状态')

    // 7. A disconnect fails a pending command fast instead of waiting out the timer.
    const disconnectPromise = adapter.send({
      participant_id: regJson.participant_id,
      conversation_id: 'session-1',
      content: 'cancel',
      extra: { operation: 'cancel_local_agent', session_id: 'session-1' },
    })
    await nextWsFrame(ws)
    ws.close()
    await expect(disconnectPromise).rejects.toThrow('未连接')

    // 8. Long user input still folds into <dataDir>/workbench/detail.
    const longDesc = '详情-'.repeat(120)
    const uiRes = await fetch(`${baseUrl}/messages`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        sender_id: regJson.participant_id,
        protocol_version: 2,
        message_id: 'ui-1',
        conversation_id: 'sess-e2e',
        type: 'desktop.user_input.requested',
        payload: {
          actor_id: 'dsh:standard',
          request_id: 'req-ui-1',
          input: {
            questions: [
              {
                question: 'Pick target',
                options: [
                  { label: 'Option A', description: longDesc },
                  { label: 'Option B', description: longDesc },
                ],
              },
            ],
          },
        },
      }),
    })
    expect(uiRes.status).toBe(200)
    const foldNotice = enqueued.find((content) => content.includes('Option A'))
    expect(foldNotice).toBeDefined()
    expect(foldNotice).not.toContain(longDesc)
    const detailPathMatch = /见文件：(.*?)，可用 read_file/.exec(foldNotice!)
    expect(detailPathMatch?.[1]).toBeTruthy()
    expect(readFileSync(detailPathMatch![1]!, 'utf8')).toContain(longDesc)
    expect(
      path.resolve(detailPathMatch![1]!).startsWith(path.resolve(tmp, 'workbench', 'detail')),
    ).toBe(true)
    expect(existsSync(path.join(tmp, 'coworker_desktop'))).toBe(false)

    // 9. The registration can be deleted once the connection is gone.
    const delAfterClose = await fetch(
      `${baseUrl}/api/communicate/register/${encodeURIComponent(regJson.registration_id)}`,
      { method: 'DELETE', headers: { authorization: 'Bearer bridge-tok' } },
    )
    expect(delAfterClose.status).toBe(200)
  })
})
