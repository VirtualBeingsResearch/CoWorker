import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { serve } from '@hono/node-server'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { ChannelRegistry, DesktopDispatcher, DesktopRegistry } from '@coworker/channels'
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
import { createApp } from '../../src/app.js'
import { StreamChannelAdapter, StreamHub } from '../../src/streamHub.js'
import { streamChannelDescriptor } from '../../src/plugins/streamChannelPlugin.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

describe('E2E: Desktop Bridge HTTP + WebSocket workflow', () => {
  it('registers client, connects WS, pins snapshot, folds long user input, pushes request_id outbound, and cleans up on disconnect', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-e2e-bridge-'))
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
    const desktopRegistry = new DesktopRegistry(runtime.shortTerm, path.join(tmp, 'desktop'))
    const desktopDispatcher = new DesktopDispatcher(desktopRegistry)
    streamHub.onConnectionsChange((ids) => desktopRegistry.updateConnections(ids))
    const channels = new ChannelRegistry()
    const adapter = new StreamChannelAdapter(streamHub, tmp, desktopRegistry, channels)
    channels.registerDescriptor(streamChannelDescriptor, adapter, { trustTier: 'builtin' })
    // The unified registry gate needs the inbound destination wired.
    await channels.startAll(async (msg) => {
      runtime.enqueue({
        sender_id: msg.participant_id,
        content: msg.content,
        conversation_id: msg.conversation_id,
        source: msg.source ?? msg.channel,
        attachments: msg.attachments,
      })
    })

    const app = createApp({
      config: cfg,
      runtime,
      tokens,
      streamHub,
      desktopRegistry,
      desktopDispatcher,
      channels,
    })
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve) => server.once('listening', () => resolve()))
    const { port } = server.address() as AddressInfo
    streamHub.attach(server as unknown as Server, { tokens })

    cleanups.push(async () => {
      await channels.stopAll({ reason: 'shutdown' })
      streamHub.closeAll()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      runtime.close()
      await memory.close()
      rmSync(tmp, { recursive: true, force: true })
    })

    const baseUrl = `http://127.0.0.1:${port}`
    const auth = { authorization: 'Bearer bridge-tok', 'content-type': 'application/json' }

    // 1. Register Desktop client
    const regRes = await fetch(`${baseUrl}/api/communicate/register`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        kind: 'coworker-desktop',
        client_id: 'desk-e2e-1',
        display_name: 'E2E Desktop',
        metadata: { protocol_versions: [1] },
      }),
    })
    expect(regRes.status).toBe(200)
    const regJson = (await regRes.json()) as {
      participant_id: string
      registration_id: string
      negotiated_protocol_version: number
    }
    expect(regJson.negotiated_protocol_version).toBe(1)

    // 2. Connect WebSocket
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/${encodeURIComponent(regJson.participant_id)}?token=bridge-tok`,
    )
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })

    // 3. Send actor snapshot -> silently consumed & sets pin
    const snapRes = await fetch(`${baseUrl}/messages`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        sender_id: regJson.participant_id,
        protocol_version: 1,
        message_id: 'snap-1',
        type: 'desktop.actor.snapshot',
        payload: {
          desktop_id: 'desk-e2e-1',
          actor_id: 'claude',
          display_name: 'E2E Desktop',
          projects: [],
        },
      }),
    })
    expect(snapRes.status).toBe(200)
    expect(enqueued).toHaveLength(0)
    expect(
      runtime.shortTerm.listPinned().some((p) => p.pin_id === 'coworker_desktop_registry'),
    ).toBe(true)

    // 4. Delete active registration is rejected 409 while connected
    const delActive = await fetch(
      `${baseUrl}/api/communicate/register/${encodeURIComponent(regJson.registration_id)}`,
      { method: 'DELETE', headers: { authorization: 'Bearer bridge-tok' } },
    )
    expect(delActive.status).toBe(409)

    // 5. Long user_input folds descriptions to detail file
    const longDesc = '详情-'.repeat(120)
    const uiRes = await fetch(`${baseUrl}/messages`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        sender_id: regJson.participant_id,
        protocol_version: 1,
        message_id: 'ui-1',
        conversation_id: 'sess-e2e',
        type: 'desktop.user_input.requested',
        payload: {
          actor_id: 'claude',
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
    expect(enqueued).toHaveLength(1)
    expect(enqueued[0]).toContain('Option A')
    expect(enqueued[0]).not.toContain(longDesc)
    const detailPathMatch = /见文件：(.*?)，可用 read_file/.exec(enqueued[0]!)
    expect(detailPathMatch?.[1]).toBeTruthy()
    expect(existsSync(detailPathMatch![1]!)).toBe(true)
    expect(readFileSync(detailPathMatch![1]!, 'utf8')).toContain(longDesc)

    // 6. Send outbound desktop response over WS -> injects request_id
    const wsFramePromise = new Promise<Record<string, unknown>>((resolve) => {
      ws.once('message', (buf) =>
        resolve(JSON.parse(buf.toString('utf8')) as Record<string, unknown>),
      )
    })
    await adapter.send({
      participant_id: regJson.participant_id,
      conversation_id: 'sess-e2e',
      content: 'approved',
      extra: { operation: 'resolve_request', request_id: 'req-ui-1', decision: 'accept' },
    })
    const receivedFrame = await wsFramePromise
    expect(receivedFrame['type']).toBe('chat.reply')
    expect((receivedFrame['extra'] as Record<string, unknown>)['request_id']).toBe('req-ui-1')

    // 7. Disconnect WS -> pin cleaned up and registration can now be deleted
    const wsClosed = new Promise<void>((resolve) => ws.once('close', () => resolve()))
    ws.close()
    await wsClosed
    for (
      let i = 0;
      i < 20 &&
      runtime.shortTerm.listPinned().some((p) => p.pin_id === 'coworker_desktop_registry');
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 15))
    }
    expect(
      runtime.shortTerm.listPinned().some((p) => p.pin_id === 'coworker_desktop_registry'),
    ).toBe(false)

    const delAfterClose = await fetch(
      `${baseUrl}/api/communicate/register/${encodeURIComponent(regJson.registration_id)}`,
      { method: 'DELETE', headers: { authorization: 'Bearer bridge-tok' } },
    )
    expect(delAfterClose.status).toBe(200)
  })
})
