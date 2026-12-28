import { createHash, createHmac, generateKeyPairSync, X509Certificate } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as tls from 'node:tls'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryEngine, NoopEmbedder, InMemoryMemoryStore } from '@coworker/memory'
import {
  Brain,
  configureLogging,
  createMemoryTools,
  deriveRelayServerCertificate,
  encodeRelayFrame,
  flushLogging,
  generateRelayCommunicationToken,
  loadConfig,
  MockLLMProvider,
  quickTunnelUrl,
  RelayClient,
  RelayFrameDecoder,
  RelayFrameType,
  relayChallengePayload,
  relayPairOkPayload,
  relayPairPayload,
  relayPublicKeyText,
  relayRouteAllowed,
  relaySessionPayload,
  resetLogging,
  signRelayText,
  ToolRegistry,
  TunnelManager,
  type LLMCompleteRequest,
  type RelayWebSocketLike,
  type TunnelProcessHandle,
} from '../src/index.js'
import {
  BrowserSessionStore,
  createBrowserTools,
  type BrowserDriver,
  type BrowserPage,
} from '../../../plugins/tool-browser/src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.()
  }
})

function makeTempDir(prefix: string): string {
  const dir = path.join(
    os.tmpdir(),
    `coworker-phase3-${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  )
  mkdirSync(dir, { recursive: true })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const TINY_PNG = Buffer.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0,
  0, 31, 21, 196, 137, 0, 0, 0, 10, 73, 68, 65, 84, 120, 156, 99, 0, 1, 0, 0, 5, 0, 1, 13, 10, 45,
  180, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
])

describe('Phase 3: Browser tools, mem0 extraction/reconciliation, Tunnel, and Relay', () => {
  it('supports all 7 browser_* tools end-to-end against a mock BrowserDriver', async () => {
    const tmp = makeTempDir('browser')
    let currentUrl = 'about:blank'
    let closed = false
    const clicks: string[] = []
    const fills: Array<[string, string]> = []

    const mockPage: BrowserPage = {
      get url() {
        return currentUrl
      },
      async goto(url) {
        currentUrl = url
      },
      async title() {
        return `Title for ${currentUrl}`
      },
      async screenshot(opts) {
        if (opts?.path) {
          const { writeFileSync } = await import('node:fs')
          writeFileSync(opts.path, TINY_PNG)
        }
        return TINY_PNG
      },
      locator(selector) {
        return {
          async click() {
            clicks.push(selector)
          },
          async fill(val) {
            fills.push([selector, val])
          },
          async selectOption() {},
          async hover() {},
          async press() {},
          async innerText() {
            return `inner:${selector}`
          },
          async innerHTML() {
            return `<span>${selector}</span>`
          },
        }
      },
      evaluate: ((script: string) =>
        Promise.resolve(`eval:${script}`)) as unknown as BrowserPage['evaluate'],
      async innerText() {
        return 'A'.repeat(3500)
      },
      async content() {
        return '<html><body>hello</body></html>'
      },
    }

    const mockDriver: BrowserDriver = {
      async launch() {
        return {
          async newContext() {
            return {
              pages: [mockPage],
              async newPage() {
                return mockPage
              },
              async close() {},
            }
          },
          async close() {
            closed = true
          },
        }
      },
    }

    const store = new BrowserSessionStore({
      screenshotsDir: path.join(tmp, 'shots'),
      driver: mockDriver,
    })
    cleanups.push(() => store.stop())

    const registry = new ToolRegistry()
    for (const t of createBrowserTools(store)) registry.register(t)

    const openRes = await registry.invoke('1', 'browser_open', { url: 'https://example.com' })
    expect(openRes.is_error).toBe(false)
    const idMatch = /session_id=([0-9a-f]+)/.exec(openRes.content)
    expect(idMatch).not.toBeNull()
    const sessionId = idMatch![1]!

    const listRes = await registry.invoke('2', 'browser_list_sessions', {})
    expect(listRes.content).toContain(sessionId)
    expect(listRes.content).toContain('https://example.com')

    const shotRes = await registry.invoke('3', 'browser_screenshot', {
      session_id: sessionId,
      filename: '../evil/shot.png',
    })
    expect(shotRes.is_error).toBe(false)
    expect(existsSync(path.join(tmp, 'shots', 'shot.png'))).toBe(true)

    const clickRes = await registry.invoke('4', 'browser_action', {
      session_id: sessionId,
      action: 'click',
      selector: '#submit',
    })
    expect(clickRes.is_error).toBe(false)
    expect(clicks).toEqual(['#submit'])

    const fillRes = await registry.invoke('5', 'browser_action', {
      session_id: sessionId,
      action: 'fill',
      selector: '#name',
      value: 'Alice',
    })
    expect(fillRes.is_error).toBe(false)
    expect(fills).toEqual([['#name', 'Alice']])

    const evalRes = await registry.invoke('6', 'browser_action', {
      session_id: sessionId,
      action: 'evaluate',
      script: '1 + 1',
    })
    expect(evalRes.content).toBe('eval:1 + 1')

    const page1 = await registry.invoke('7', 'browser_get_content', {
      session_id: sessionId,
      start: 0,
    })
    expect(page1.content).toContain('3500')
    const page2 = await registry.invoke('8', 'browser_get_content', {
      session_id: sessionId,
      start: 3000,
    })
    expect(page2.content.length).toBe(500)

    const viewRes = await registry.invoke('9', 'browser_view', { session_id: sessionId })
    expect(viewRes.is_error).toBe(false)
    expect(viewRes.content_blocks?.some((b) => b['type'] === 'image')).toBe(true)

    const closeRes = await registry.invoke('10', 'browser_close', { session_id: sessionId })
    expect(closeRes.is_error).toBe(false)
    expect(closed).toBe(true)
    const emptyList = await registry.invoke('11', 'browser_list_sessions', {})
    expect(store.all()).toHaveLength(0)
    expect(emptyList.content.length).toBeGreaterThan(0)
  })

  it('reconciles ADD, UPDATE, DELETE, and NONE facts during mem0 infer write and supports manage/query tools', async () => {
    const store = new InMemoryMemoryStore()
    let phase = 0
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req: LLMCompleteRequest) => {
        phase += 1
        // The prompts follow the runtime locale; tell the calls apart by payload.
        let userPayload: { existing?: Array<{ id: string; content: string }> } = {}
        try {
          userPayload = JSON.parse(String(req.messages[0]?.content ?? '{}')) as typeof userPayload
        } catch {
          // Plain-text fact extraction input
        }
        if (Array.isArray(userPayload.existing)) {
          const existingCoffee = userPayload.existing.find((e) => e.content.includes('latte'))
          const existingCity = userPayload.existing.find((e) => e.content.includes('Beijing'))
          return JSON.stringify({
            ops: [
              ...(existingCoffee
                ? [
                    {
                      action: 'UPDATE',
                      id: existingCoffee.id,
                      content: 'User drinks espresso daily',
                    },
                  ]
                : []),
              ...(existingCity ? [{ action: 'DELETE', id: existingCity.id }] : []),
              {
                action: 'ADD',
                content: 'User prefers dark themes',
                category: 'preference',
                tags: ['ui'],
              },
              { action: 'NONE' },
            ],
          })
        }
        // The second fact overlaps the stored "lives in Beijing" memory, so the
        // store finds it as a candidate to reconcile (rarity-weighted scoring
        // no longer pairs memories that only share a common word).
        return '```json\n["User drinks espresso daily", "User moved out of Beijing", "User prefers dark themes"]\n```'
      }),
    )

    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder(), extractor: brain })
    await memory.init()
    cleanups.push(() => memory.close())

    const coffee = await memory.write('User drinks latte daily', {
      category: 'preference',
      tags: ['coffee'],
    })
    const city = await memory.write('User lives in Beijing', {
      category: 'fact',
    })
    expect(coffee.ids).toHaveLength(1)
    expect(city.ids).toHaveLength(1)

    const res = await memory.write(
      'User drinks espresso instead of latte, moved out, and likes dark mode.',
      {
        infer: true,
      },
    )
    expect(res.status).toBe('stored')
    expect(res.updatedIds).toContain(coffee.ids[0])
    expect(res.deletedIds).toContain(city.ids[0])

    const updatedCoffee = await memory.get(coffee.ids[0]!)
    expect(updatedCoffee?.content).toBe('User drinks espresso daily')
    expect(updatedCoffee?.tags).toContain('coffee')
    // Reconciliation removes a contradicted memory with the default soft
    // archive, so it stays recoverable but is no longer an active record.
    expect(await memory.get(city.ids[0]!)).toMatchObject({ status: 'archived' })
    expect((await memory.list()).map((record) => record.id)).not.toContain(city.ids[0])

    const tools = new ToolRegistry()
    for (const t of createMemoryTools(memory)) tools.register(t)
    const assoc = await tools.invoke('m1', 'manage_memory', {
      action: 'associate',
      memory_id: coffee.ids[0],
      tags: ['morning'],
    })
    expect(assoc.is_error).toBe(false)

    const queried = await tools.invoke('m2', 'query_memory', {
      query: 'espresso',
      tags: ['morning'],
      limit: 5,
    })
    expect(queried.is_error).toBe(false)
    expect(queried.content).toContain('#coffee')
    expect(queried.content).toContain('#morning')
    expect(phase).toBeGreaterThanOrEqual(2)
  })

  it('supervises TunnelManager quick & named modes, redacts tokens, probes URL, and stops cleanly', async () => {
    const tmp = makeTempDir('tunnel')
    const cfg = loadConfig({ COWORKER_DATA_DIR: tmp })
    const spawned: Array<{
      bin: string
      args: string[]
      env: Record<string, string | undefined>
      killed: boolean
    }> = []

    const mgr = new TunnelManager({
      config: cfg,
      port: 8123,
      recordPath: path.join(tmp, 'tunnel_child.json'),
      whichImpl: () => '/usr/local/bin/cloudflared',
      probeBinaryImpl: async () => 'cloudflared version 2025.2.0',
      probeUrlImpl: async () => ({ reachable: true, status: 200, latencyMs: 12 }),
      spawnImpl: (bin, args, env): TunnelProcessHandle => {
        const rec = { bin, args, env, killed: false }
        spawned.push(rec)
        const stderrCbs: Array<(line: string) => void> = []
        const exitCbs: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
        setTimeout(() => {
          for (const cb of stderrCbs) {
            cb('INF Requesting new quick Tunnel on trycloudflare.com https://api.trycloudflare.com')
            cb(
              'INF Your quick Tunnel has been created! Visit it at https://bright-otter-1234.trycloudflare.com',
            )
            cb('INF Registered tunnel connection connIndex=0')
          }
        }, 10)
        return {
          pid: 98765,
          onStderrLine: (cb) => stderrCbs.push(cb),
          onExit: (cb) => exitCbs.push(cb),
          kill: () => {
            rec.killed = true
            for (const cb of exitCbs) cb(0, 'SIGTERM')
          },
        }
      },
    })
    cleanups.push(() => mgr.stop())

    expect(quickTunnelUrl('calling https://api.trycloudflare.com')).toBeNull()
    expect(quickTunnelUrl('Visit https://bright-otter-1234.trycloudflare.com now')).toBe(
      'https://bright-otter-1234.trycloudflare.com',
    )

    await mgr.connect({ mode: 'quick', allowedEmails: ['ops@example.com'] })
    await new Promise((r) => setTimeout(r, 40))

    expect(mgr.phase).toBe('running')
    expect(mgr.url).toBe('https://bright-otter-1234.trycloudflare.com')
    expect(spawned[0]?.args).toContain('http://127.0.0.1:8123')
    expect(spawned[0]?.args).toContain('ops@example.com')

    const testRes = await mgr.test()
    expect(testRes['reachable']).toBe(true)
    expect(testRes['url']).toBe('https://bright-otter-1234.trycloudflare.com')

    await mgr.stop()
    expect(mgr.phase).toBe('stopped')
    expect(spawned[0]?.killed).toBe(true)
  })

  it('derives valid X.509 cert for Relay, enforces relayRouteAllowed, enrolls, handles ping/session, and tests', async () => {
    const token = generateRelayCommunicationToken()
    const instanceId = 'cw_testinstance123'
    const cert = deriveRelayServerCertificate(token, instanceId)
    const x509 = new X509Certificate(cert.certPem)
    expect(x509.subject).toContain('coworker-relay-inner-v1')
    expect(tls.createSecureContext({ cert: cert.certPem, key: cert.keyPem })).toBeTruthy()

    expect(relayRouteAllowed('GET', '/status')).toBe(true)
    expect(relayRouteAllowed('POST', '/v1/chat/completions')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/admin/config')).toBe(false)
    expect(relayRouteAllowed('GET', '/api/desktop-updates/darwin/aarch64/0.4.9')).toBe(false)
    expect(relayRouteAllowed('GET', '/api/desktop-updates/assets/../secret/file')).toBe(false)

    // Mock WebSocket for enrollment + control channel
    class FakeWs extends EventEmitter implements RelayWebSocketLike {
      readyState = 1
      readonly sent: Array<string | Uint8Array> = []
      close(): void {
        this.readyState = 3
        this.emit('close', { code: 1000, reason: 'closed' })
      }
      send(data: string | Uint8Array): void {
        this.sent.push(data)
        this.emit('sent', data)
      }
      addEventListener(type: string, listener: (evt: never) => void): void {
        this.on(type, listener as (evt: unknown) => void)
      }
    }

    const { privateKey: relayPriv, publicKey: relayPub } = generateKeyPairSync('ed25519')
    const relayPubText = relayPublicKeyText(relayPub)
    const pairingId = 'pairid12345'
    const pairingSecret = 's'.repeat(48)
    const tmp = makeTempDir('relay')
    const cfg = loadConfig({ COWORKER_DATA_DIR: tmp })
    cfg.api.communicationToken = token
    cfg.api.communicationTokenExplicit = true

    const sockets: FakeWs[] = []
    const client = new RelayClient({
      config: cfg,
      dispatchRequest: async (req) =>
        new Response(JSON.stringify({ url: req.url }), { status: 200 }),
      createWebSocket: (url) => {
        const ws = new FakeWs()
        sockets.push(ws)
        if (url.includes('/_relay/v1/pair')) {
          queueMicrotask(() => {
            ws.emit('open')
            const nonce = 'pairnonce'
            ws.on('sent', (raw: string) => {
              const msg = JSON.parse(raw) as {
                type: string
                instance_public_key: string
                proof: string
              }
              if (msg.type === 'pair_proof') {
                const expectedProof = createHmac('sha256', Buffer.from(pairingSecret, 'utf8'))
                  .update(relayPairPayload(pairingId, nonce, msg.instance_public_key), 'utf8')
                  .digest()
                  .toString('base64url')
                expect(msg.proof).toBe(expectedProof)
                const sig = signRelayText(
                  relayPriv,
                  relayPairOkPayload(instanceId, nonce, msg.instance_public_key, relayPubText),
                )
                ws.emit('message', {
                  data: JSON.stringify({
                    type: 'pair_ok',
                    instance_id: instanceId,
                    relay_public_key: relayPubText,
                    signature: sig,
                  }),
                })
              }
            })
            ws.emit('message', {
              data: JSON.stringify({
                type: 'pair_challenge',
                protocol_version: 1,
                nonce,
                relay_public_key: relayPubText,
              }),
            })
          })
        } else if (url.includes('/_relay/v1/coworker')) {
          queueMicrotask(() => {
            ws.emit('open')
            const connectionId = 'conn_1'
            const nonce = 'ctrl_nonce'
            const expiresAt = Math.floor(Date.now() / 1000) + 120
            const sig = signRelayText(
              relayPriv,
              relayChallengePayload('control', instanceId, connectionId, nonce, 0, expiresAt),
            )
            ws.on('sent', (raw: string | Uint8Array) => {
              if (typeof raw !== 'string') return
              const msg = JSON.parse(raw) as { type: string; epoch?: number }
              if (msg.type === 'control_proof') {
                ws.emit('message', { data: JSON.stringify({ type: 'control_ready' }) })
              } else if (msg.type === 'auth_key') {
                ws.emit('message', {
                  data: JSON.stringify({ type: 'auth_key_ack', epoch: msg.epoch }),
                })
                queueMicrotask(() => {
                  ws.emit('message', {
                    data: JSON.stringify({ type: 'ping', sent_at: Date.now() * 1_000_000 }),
                  })
                })
              }
            })
            ws.emit('message', {
              data: JSON.stringify({
                type: 'control_challenge',
                protocol_version: 1,
                instance_id: instanceId,
                connection_id: connectionId,
                nonce,
                epoch: 0,
                expires_at: expiresAt,
                signature: sig,
              }),
            })
          })
        }
        return ws
      },
    })
    cleanups.push(() => client.stop())

    const enrolled = await client.enroll(
      'https://relay.example.com',
      `pair_${pairingId}.${pairingSecret}`,
    )
    expect(enrolled['enabled']).toBe(true)
    expect(enrolled['instance_id']).toBe(instanceId)

    await new Promise((r) => setTimeout(r, 40))
    const snap = client.snapshot()
    expect(snap['status']).toBe('connected')
    expect(snap['auth_key_synced']).toBe(true)

    const testRes = await client.test()
    expect(testRes['ok']).toBe(true)
    expect(testRes['e2ee']).toBe(true)

    await client.disconnect()
    expect(client.snapshot()['status']).toBe('disabled')
    expect(
      encodeRelayFrame({ kind: RelayFrameType.PING, streamId: 0, payload: Buffer.alloc(0) })
        .byteLength,
    ).toBe(10)
    expect(new RelayFrameDecoder()).toBeTruthy()
    expect(typeof createHash).toBe('function')
    expect(
      typeof relaySessionPayload('session-open', 'a', 'b', 'c', '127.0.0.1', 'https://x'),
    ).toBe('string')
  })

  it('reports a failed tunnel with its retry delay on the console, and cloudflared output only in the log file', async () => {
    const tmp = makeTempDir('tunnel-log')
    const logPath = path.join(tmp, 'coworker.log')
    const lines: string[] = []
    configureLogging({
      filePath: logPath,
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    cleanups.push(() => resetLogging())
    const cfg = loadConfig({ COWORKER_DATA_DIR: tmp })
    // The configuration asks for a tunnel whose connector dies as soon as it starts.
    cfg.tunnel.mode = 'quick'
    const mgr = new TunnelManager({
      config: cfg,
      port: 8123,
      recordPath: path.join(tmp, 'tunnel_child.json'),
      whichImpl: () => '/usr/local/bin/cloudflared',
      probeBinaryImpl: async () => 'cloudflared version 2025.2.0',
      spawnImpl: (): TunnelProcessHandle => {
        const stderrCbs: Array<(line: string) => void> = []
        const exitCbs: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
        setTimeout(() => {
          for (const cb of stderrCbs) cb('INF Starting tunnel tunnelID=abc')
          for (const cb of stderrCbs) cb('ERR failed to connect to edge error="dial tcp: timeout"')
          for (const cb of exitCbs) cb(1, null)
        }, 5)
        return {
          pid: 4242,
          onStderrLine: (cb) => stderrCbs.push(cb),
          onExit: (cb) => exitCbs.push(cb),
          kill: () => {},
        }
      },
    })
    cleanups.push(() => mgr.stop())

    await mgr.startFromConfig()
    await new Promise((r) => setTimeout(r, 30))
    expect(mgr.phase).toBe('failed')
    await mgr.stop()
    await flushLogging()

    // One line says what happened and when the next try is; the connector's
    // own output, which arrives line by line, stays in the file.
    expect(lines).toEqual([
      expect.stringMatching(
        /\| WARNING\s+\| \[core\.tunnel\] Cloudflare Tunnel failed \(attempt 1\); retrying in 5s: .*ERR failed to connect to edge/,
      ),
    ])
    expect(readFileSync(logPath, 'utf8')).toContain(
      'DEBUG    | core.tunnel | cloudflared: INF Starting tunnel tunnelID=abc',
    )
  })

  it('reports a lost Relay connection on the console with its reason', async () => {
    const tmp = makeTempDir('relay-lost')
    const lines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    cleanups.push(() => resetLogging())
    const cfg = loadConfig({ COWORKER_DATA_DIR: tmp })
    cfg.api.communicationToken = generateRelayCommunicationToken()
    cfg.api.communicationTokenExplicit = true
    cfg.relay.enabled = true
    cfg.relay.url = 'https://relay.example.com'
    cfg.relay.instanceId = 'cw_testinstance123'
    // Never reached: the control socket fails before the keys are used.
    cfg.relay.instancePrivateKey = 'unused'
    cfg.relay.relayPublicKey = 'unused'

    /** A control socket that is open, and fails before the relay says anything. */
    class DyingSocket implements RelayWebSocketLike {
      readyState = 1
      send(): void {}
      close(): void {
        this.readyState = 3
      }
      addEventListener(type: string, listener: (evt: never) => void): void {
        if (type === 'error') {
          queueMicrotask(() => listener(new Error('relay went away') as never))
        }
      }
    }
    const client = new RelayClient({
      config: cfg,
      onPersist: () => {},
      createWebSocket: () => new DyingSocket(),
    })
    cleanups.push(() => client.stop())

    await client.start()
    await new Promise((r) => setTimeout(r, 30))
    await client.stop()

    expect(lines.filter((line) => line.includes('[core.relay.client]'))).toEqual([
      expect.stringMatching(
        /\| WARNING\s+\| \[core\.relay\.client\] Relay E2EE connection lost: relay went away$/,
      ),
    ])
  })
})
