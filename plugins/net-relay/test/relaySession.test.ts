import { createHash, createHmac, generateKeyPairSync, X509Certificate } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as tls from 'node:tls'
import { afterEach, describe, expect, it } from 'vitest'
import { configureLogging, loadConfig, resetLogging } from '@coworker/core'
import {
  deriveRelayPrivateKey,
  deriveRelayServerCertificate,
  encodeRelayFrame,
  generateRelayCommunicationToken,
  isRelaySafeToken,
  loadRelayPublicKey,
  RelayClient,
  signRelayText,
  verifyRelayText,
  RelayFrameDecoder,
  RelayFrameType,
  relayChallengePayload,
  relayPairOkPayload,
  relayPairPayload,
  relayPublicKeyText,
  relayRouteAllowed,
  relaySessionPayload,
  resolveRelayRequestUrl,
  type RelayWebSocketLike,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn) await fn()
  }
})

function makeTempDir(prefix: string): string {
  const dir = path.join(
    os.tmpdir(),
    `coworker-net-relay-${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  )
  mkdirSync(dir, { recursive: true })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('RelayClient end-to-end session', () => {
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

    await expect
      .poll(() => client.snapshot())
      .toMatchObject({
        status: 'connected',
        auth_key_synced: true,
      })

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
  it('reports a lost Relay connection on the console with its reason', async () => {
    const tmp = makeTempDir('relay-lost')
    const lines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line: string) => lines.push(line),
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
    await expect
      .poll(() => lines.filter((line) => line.includes('[core.relay.client]')).length)
      .toBe(1)
    await client.stop()

    expect(lines.filter((line) => line.includes('[core.relay.client]'))).toEqual([
      expect.stringMatching(
        /\| WARNING\s+\| \[core\.relay\.client\] Relay E2EE connection lost: relay went away$/,
      ),
    ])
  })
})

describe('relay route policy', () => {
  it('enforces Relay route allowlist and blocks path traversal segments', () => {
    expect(relayRouteAllowed('GET', '/status')).toBe(true)
    expect(relayRouteAllowed('POST', '/messages')).toBe(true)
    expect(relayRouteAllowed('GET', '/v1/models')).toBe(true)
    expect(relayRouteAllowed('POST', '/v1/chat/completions')).toBe(true)
    expect(relayRouteAllowed('POST', '/api/communicate/register')).toBe(true)
    expect(relayRouteAllowed('DELETE', '/api/communicate/register/reg_1')).toBe(true)
    expect(relayRouteAllowed('GET', '/sse/client-1')).toBe(true)
    // The removed desktop-update distribution API is no longer exposed through Relay.
    expect(relayRouteAllowed('GET', '/api/desktop-updates/darwin/aarch64/0.4.9')).toBe(false)
    expect(relayRouteAllowed('GET', '/api/desktop-updates/assets/0.4.9/app.dmg')).toBe(false)

    // Desktop/Workbench read and equal-node im-proto routes.
    expect(relayRouteAllowed('GET', '/profile')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/chat/sprites')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/mailbox/unread')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/attention/snapshot')).toBe(true)
    expect(relayRouteAllowed('GET', '/.well-known/agent-card.json')).toBe(true)
    expect(relayRouteAllowed('POST', '/a2a')).toBe(true)

    // Removed legacy room/peer proxy routes are blocked over Relay.
    expect(relayRouteAllowed('GET', '/api/rooms')).toBe(false)
    expect(relayRouteAllowed('POST', '/api/rooms')).toBe(false)
    expect(relayRouteAllowed('GET', '/api/rooms/room-1')).toBe(false)
    expect(relayRouteAllowed('GET', '/api/peer/card')).toBe(false)
    expect(relayRouteAllowed('GET', '/a2a')).toBe(false)
    expect(relayRouteAllowed('POST', '/.well-known/agent-card.json')).toBe(false)

    expect(relayRouteAllowed('GET', '/api/admin/config')).toBe(false)
    expect(relayRouteAllowed('POST', '/api/admin/restart')).toBe(false)
    expect(relayRouteAllowed('GET', '/api/desktop-updates/assets/../0.4.9/app.dmg')).toBe(false)
    expect(relayRouteAllowed('GET', '/sse/a%2Fb')).toBe(false)
    // Attention policy is a configuration write and stays local.
    expect(relayRouteAllowed('POST', '/api/attention/policy')).toBe(false)
    expect(relayRouteAllowed('PUT', '/api/attention/policy')).toBe(false)
  })
  it('binds the claimed Relay path to the exact dispatch URL, preserving its query', () => {
    const path = '/api/mailbox/unread'
    const target = `${path}?actor=main&limit=20`
    const url = resolveRelayRequestUrl('GET', path, target)
    expect(url?.href).toBe(`http://127.0.0.1${target}`)
    expect(resolveRelayRequestUrl('GET', path)?.pathname).toBe(path)
    // Even two separately permitted routes must agree.
    expect(resolveRelayRequestUrl('GET', '/status', '/profile')).toBeNull()
    for (const other of [
      '/./status',
      '//status',
      'http://example.test/status',
      '/status#',
      '/status\t',
    ]) {
      expect(resolveRelayRequestUrl('GET', '/status', other), other).toBeNull()
    }
    expect(resolveRelayRequestUrl('GET', '/api/admin/config')).toBeNull()
  })
  it('accepts actor ID colons but rejects ambiguous segments in Relay parameters', () => {
    for (const [method, pattern] of [
      ['GET', '/sse/{id}'],
      ['DELETE', '/api/communicate/register/{id}'],
    ] as const) {
      for (const id of [
        '',
        '.',
        '..',
        '%2e',
        '%2F',
        '%252F',
        '%5c',
        'a\\b',
        'a?b',
        'a#b',
        'a\nb',
      ]) {
        const path = pattern.replace('{id}', id)
        expect(relayRouteAllowed(method, path), path).toBe(false)
        expect(resolveRelayRequestUrl(method, path), path).toBeNull()
      }
    }
    for (const id of ['actor:main', 'actor%3Amain']) {
      expect(resolveRelayRequestUrl('GET', `/sse/${id}`)?.pathname).toBe(`/sse/${id}`)
    }
    expect(relayRouteAllowed('DELETE', '/api/communicate/register/reg%3A1')).toBe(false)
  })
})

describe('relay python-compat codec', () => {
  it('derives deterministic Relay Ed25519 keys, signs/verifies, and decodes chunked binary frames', () => {
    const token = generateRelayCommunicationToken()
    expect(isRelaySafeToken(token)).toBe(true)
    expect(isRelaySafeToken('weak-token')).toBe(false)

    const priv = deriveRelayPrivateKey(token, 'cw_inst_12345678', 'auth')
    const pubText = relayPublicKeyText(priv)
    const pub = loadRelayPublicKey(pubText)

    const payload = relayChallengePayload('server', 'cw_inst_12345678', 'conn-1', 'nonce', 1, 9999)
    const sig = signRelayText(priv, payload)
    expect(verifyRelayText(pub, payload, sig)).toBe(true)
    expect(verifyRelayText(pub, `${payload}!`, sig)).toBe(false)

    // Binary frame round-trip across split TCP chunks
    const raw = encodeRelayFrame({
      kind: RelayFrameType.REQUEST_START,
      streamId: 42,
      payload: Buffer.from('{"method":"GET","path":"/status"}', 'utf8'),
    })
    const decoder = new RelayFrameDecoder()
    expect(decoder.feed(raw.subarray(0, 5))).toHaveLength(0)
    const decoded = decoder.feed(raw.subarray(5))
    expect(decoded).toHaveLength(1)
    expect(decoded[0]?.kind).toBe(RelayFrameType.REQUEST_START)
    expect(decoded[0]?.streamId).toBe(42)
    expect(decoded[0]?.payload.toString('utf8')).toContain('/status')
  })
})
