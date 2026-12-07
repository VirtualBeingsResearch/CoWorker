import { mkdtempSync, existsSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createImNodeIdentity, exportEncryptedIdentity } from '@virtualbeings/im-proto/wire'
import { CoworkerHost } from '../src/host/plugin.js'
import { createHumanImRuntime } from '../src/host/im/runtime.js'
import type { DshContext, RpcHandler } from '../src/host/dsh/types.js'

const roots: string[] = []
const hosts: CoworkerHost[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface HostFixture {
  readonly root: string
  readonly host: CoworkerHost
  readonly rpc: RpcHandler
  readonly routes: Map<string, { handler: (req: never, res: never) => void | Promise<void> }>
}

function createHost(): HostFixture {
  const root = mkdtempSync(path.join(os.tmpdir(), 'human-im-host-'))
  roots.push(root)
  const routes = new Map<string, { handler: (req: never, res: never) => void | Promise<void> }>()
  let rpc: RpcHandler | undefined
  const connection = {
    rpc: {
      handle(_channel: string, handler: RpcHandler) {
        rpc = handler
        return () => {
          rpc = undefined
        }
      },
    },
    requestRejection: () => undefined,
  }
  const services: Record<string, unknown> = {
    connection,
    webServer: {
      register(route: { path: string; handler: (req: never, res: never) => void | Promise<void> }) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
  }
  const ctx = {
    get: <T = unknown>(name: string): T | undefined => services[name] as T | undefined,
    effect: () => () => {},
    inject: (names: string[], callback: (scope: DshContext) => void) => {
      if (names.every((name) => services[name] !== undefined))
        callback(ctx as unknown as DshContext)
      return () => {}
    },
    on: () => () => {},
  } as unknown as DshContext
  const host = new CoworkerHost(ctx, { coworkers: [], dshHome: root })
  hosts.push(host)
  return {
    root,
    host,
    routes,
    get rpc() {
      if (!rpc) throw new Error('Host RPC did not register')
      return rpc
    },
  }
}

async function rpc(fixture: HostFixture, endpoint: string, payload: Record<string, unknown> = {}) {
  return fixture.rpc(endpoint, payload, new AbortController().signal)
}

async function postA2a(
  fixture: HostFixture,
  body: Uint8Array,
  headers: Headers,
): Promise<{ status: number; body: string }> {
  const route = fixture.routes.get('/a2a')
  if (!route) throw new Error('Host /a2a route is missing')
  let status = 0
  let responseBody = ''
  let resolve!: () => void
  const complete = new Promise<void>((done) => {
    resolve = done
  })
  const request = {
    method: 'POST',
    headers: Object.fromEntries(
      ['x-im-node-id', 'x-im-timestamp', 'x-im-signature'].flatMap((key) => {
        const value = headers.get(key)
        return value === null ? [] : [[key, value]]
      }),
    ),
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(body)
    },
  }
  const response = {
    writeHead(code: number) {
      status = code
      return this
    },
    end(value?: string | Buffer) {
      responseBody = value?.toString() ?? ''
      resolve()
      return this
    },
  }
  await route.handler(request as never, response as never)
  await complete
  return { status, body: responseBody }
}

describe('Human IM Host lifecycle', () => {
  it('isolates human identity, pairing, signed ingress, settings, and Workbench RPC', async () => {
    const priorPublicUrl = process.env['DSH_IM_PUBLIC_URL']
    process.env['DSH_IM_PUBLIC_URL'] = 'https://im.example.test/a2a'
    try {
      const fixture = createHost()
      await fixture.host.snapshot()

      const nodeResult = await rpc(fixture, 'im.getNode')
      expect(nodeResult.ok).toBe(true)
      if (!nodeResult.ok) throw new Error(nodeResult.error.message)
      const node = nodeResult.value as Record<string, unknown>
      const initialNodeId = String(node['node_id'])
      expect(initialNodeId).toMatch(/^im_/)
      // Desktop defaults follow the integration design: the resident node can
      // host rooms and relay for peers (create-room works out of the box).
      expect(node['capabilities']).toEqual({ participant: true, relay: true, host: true })
      expect(JSON.stringify(node)).not.toMatch(/private_key|enc_private_key/i)
      const settings = node['settings'] as Record<string, unknown>
      expect(settings).toEqual({
        capabilities: { participant: true, relay: true, host: true },
        allow_auto_join_rooms: true,
        allow_relay: true,
      })

      const changed = await rpc(fixture, 'im.updateSettings', {
        settings: {
          capabilities: { participant: true, relay: true, host: false },
          allow_auto_join_rooms: false,
        },
      })
      expect(changed.ok).toBe(true)
      const disabledRoom = await rpc(fixture, 'im.room.create', {
        kind: 'group',
        name: 'must stay local-only',
      })
      expect(disabledRoom.ok).toBe(false)
      if (disabledRoom.ok) throw new Error('host-disabled room creation should fail')
      expect(disabledRoom.error.message).toMatch(/host_disabled|host capability/i)
      const pairing = await rpc(fixture, 'im.exportPairing')
      expect(pairing.ok).toBe(true)
      if (!pairing.ok) throw new Error(pairing.error.message)
      const exported = pairing.value as { pairing_code: string; card: { url: string } }
      expect(exported.card.url).toBe('https://im.example.test/a2a')
      expect(exported.pairing_code).toContain('im-id:v1:')

      const guestData = path.join(fixture.root, 'guest')
      const guestIdentity = await createImNodeIdentity({ actors: ['default'] })
      let signedRequest: { body: Uint8Array; headers: Headers } | undefined
      const guest = await createHumanImRuntime({
        dataDir: guestData,
        identity: guestIdentity,
        name: 'Guest',
        endpoints: ['https://guest.example.test/a2a'],
        transport: async (_peer, request) => {
          signedRequest = request
          const result = await postA2a(fixture, request.body, request.headers)
          if (result.status < 200 || result.status > 299) throw new Error(`HTTP ${result.status}`)
        },
      })
      try {
        const added = await rpc(fixture, 'im.addPeer', { pairing_code: await guest.pairingCode() })
        expect(added.ok).toBe(true)
        const peerList = await rpc(fixture, 'im.listPeers')
        expect(peerList.ok).toBe(true)
        if (!peerList.ok) throw new Error(peerList.error.message)
        expect(peerList.value).toHaveLength(1)
        expect(JSON.stringify(peerList.value)).not.toContain('"relay_token":"')

        const unauthenticated = await postA2a(
          fixture,
          new TextEncoder().encode('{}'),
          new Headers(),
        )
        expect(unauthenticated.status).toBe(401)
        await guest.addPeer(exported.pairing_code)
        await guest.sendTransient([String(node['node_id'])], 'peer.room.ping', {})
        expect(signedRequest).toBeDefined()
        expect(signedRequest?.headers.get('x-im-node-id')).toBe(guestIdentity.node_id)
        expect(signedRequest?.headers.get('x-im-signature')).toBeTruthy()

        const baseline = await rpc(fixture, 'workbench.baseline')
        expect(baseline.ok).toBe(true)
        if (!baseline.ok) throw new Error(baseline.error.message)
        const baselineValue = baseline.value as Record<string, unknown>
        expect(Object.keys(baselineValue).sort()).toEqual([
          'capabilities',
          'config',
          'coworkers',
          'generatedAt',
          'models',
        ])
        for (const obsolete of [
          'baseline',
          'rooms.list',
          'rooms.create',
          'messages.history',
          'peers.overview',
          'migration.execute',
          'workbench.rooms.list',
        ]) {
          const result = await rpc(fixture, obsolete)
          expect(result).toMatchObject({ ok: false, error: { code: 'coworker/unknown_endpoint' } })
        }

        const guestBundle = guestIdentity.node_id
        const importResult = await rpc(fixture, 'im.importIdentity', {
          bundle: await exportEncryptedIdentity(guestIdentity, 'lifecycle test passphrase'),
          passphrase: 'lifecycle test passphrase',
        })
        expect(importResult.ok).toBe(true)
        const importedNode = await rpc(fixture, 'im.getNode')
        expect(importedNode.ok).toBe(true)
        if (!importedNode.ok) throw new Error(importedNode.error.message)
        const imported = importedNode.value as Record<string, unknown>
        expect(imported['node_id']).toBe(guestBundle)
        expect(
          existsSync(path.join(fixture.root, 'im', String(guestBundle), 'human-im.sqlite')),
        ).toBe(true)
        expect(existsSync(path.join(fixture.root, 'im', initialNodeId, 'human-im.sqlite'))).toBe(
          true,
        )
        // Settings live per identity: the imported guest node boots with the
        // fresh desktop defaults, not the disabled settings of the old node.
        expect(imported['settings']).toEqual({
          capabilities: { participant: true, relay: true, host: true },
          allow_auto_join_rooms: true,
          allow_relay: true,
        })
      } finally {
        await guest.close()
      }
    } finally {
      if (priorPublicUrl === undefined) delete process.env['DSH_IM_PUBLIC_URL']
      else process.env['DSH_IM_PUBLIC_URL'] = priorPublicUrl
    }
  })
})
