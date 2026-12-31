import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { Browser, Locator, Page } from 'playwright'
import { expect, it } from 'vitest'
import { chromiumReady, webReactReady } from './browser-gate.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '../../..')
const web = path.join(repo, 'apps/web')
const requirePlugin = createRequire(path.join(repo, 'packages/dsh-plugin/package.json'))
const { chromium } = requirePlugin('playwright')
const ready = chromiumReady(chromium) && webReactReady(repo)

// A minimal DSH client context mounts the plugin's main slot into its own React root.
const mountSlots = `
import * as React from 'react'
import * as Jsx from 'react/jsx-runtime'
import * as ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'
const runtime = { react: React, 'react/jsx-runtime': Jsx, 'react-dom': ReactDOM }
window.__ModuleLoader__ = {
  load({ factory }) {
    const { apply } = factory((name) => runtime[name])
    const entries = new Map()
    apply({
      connection: { rpc: window.fixtureRpc },
      layout: {},
      locale: { register: () => () => {}, bind: () => (key) => key, getLocale: () => ({ active: 'en' }) },
      effect: (setup) => setup(),
      slots: {
        inject: (_, setup) => setup(),
        register({ name }, component) {
          entries.set(name, component)
          return () => entries.delete(name)
        },
      },
    })
    const root = createRoot(document.getElementById('main'))
    root.render(React.createElement(entries.get('main'), { view: 'page', t: (key) => key }))
  },
}
`

const HOUR = 3_600_000
const MINUTE = 60_000
const NOW = Date.now()
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString()

/** Four peers covering every row state: online, blocked, disabled, and unknown. */
function peersFixture(): Record<string, unknown>[] {
  return [
    {
      nodeId: 'im_alpha',
      name: 'Alpha Node',
      originalName: 'Alpha Node',
      endpoint: 'https://alpha.example.test/a2a',
      actors: ['alpha'],
      enabled: true,
      canHost: true,
      roomDm: true,
      capabilities: { participant: true, relay: false, host: true },
      publicKey: 'A'.repeat(64),
      encKeyEpoch: 1,
      pairedAt: at(-48 * HOUR),
      updatedAt: at(-HOUR),
      transport: { mode: 'direct' },
      health: { status: 'online', lastVerifiedAt: at(-5 * MINUTE) },
      outbox: { dmQueued: 0, dmFailed: 0, roomPending: 0, relayQueued: 0 },
    },
    {
      nodeId: 'im_beta',
      name: 'Beta Node',
      originalName: 'Beta Node',
      endpoint: 'https://beta.example.test/a2a',
      actors: ['beta'],
      enabled: true,
      canHost: true,
      roomDm: true,
      capabilities: { participant: true, relay: true, host: true },
      publicKey: 'B'.repeat(64),
      pairedAt: at(-24 * HOUR),
      updatedAt: at(-10 * MINUTE),
      transport: { mode: 'relay', relayUrl: 'https://relay.example.test/cw/beta' },
      health: { status: 'degraded', lastError: 'unreachable', lastErrorAt: at(-2 * MINUTE) },
      outbox: { dmQueued: 2, dmFailed: 1, roomPending: 1, relayQueued: 2 },
    },
    {
      nodeId: 'im_gamma',
      name: 'Gamma Node',
      originalName: 'Gamma Node',
      endpoint: 'https://gamma.example.test/a2a',
      actors: ['gamma'],
      enabled: false,
      canHost: false,
      capabilities: { participant: true, relay: false, host: false },
      publicKey: 'C'.repeat(64),
      pairedAt: at(-72 * HOUR),
      transport: { mode: 'direct' },
      health: { status: 'disabled' },
      outbox: { dmQueued: 0, dmFailed: 0, roomPending: 0, relayQueued: 0 },
    },
    {
      nodeId: 'im_delta',
      name: 'Delta Node',
      originalName: 'Delta Node',
      endpoint: 'https://delta.example.test/a2a',
      actors: ['delta'],
      enabled: true,
      canHost: false,
      capabilities: { participant: true, relay: false, host: false },
      publicKey: 'D'.repeat(64),
      transport: { mode: 'direct' },
      outbox: { dmQueued: 0, dmFailed: 0, roomPending: 0, relayQueued: 0 },
    },
  ]
}

function betaMessage(): Record<string, unknown> {
  return {
    id: 'msg-beta-1',
    peerNodeId: 'im_beta',
    actorId: 'beta',
    direction: 'inbound',
    text: 'Hello from beta',
    timestamp: at(-2 * MINUTE),
    status: 'received',
  }
}

type FixtureOptions = {
  peers?: readonly Record<string, unknown>[]
  rooms?: readonly Record<string, unknown>[]
  roomActionResult?: Record<string, unknown>
  messages?: readonly Record<string, unknown>[]
  outbox?: Record<string, unknown>
  pairingError?: string
  routes?: readonly Record<string, unknown>[]
  addedPeer?: Record<string, unknown>
  probeResults?: readonly Record<string, unknown>[]
}

/**
 * The DSH RPC fixture for the connected-peer surfaces. Mutating handlers write
 * back into `window.fixturePeers` / `window.fixtureMessages` so the workspace's
 * snapshot reload sees the change, and every mutating call is recorded in
 * `window.fixtureCalls` for payload assertions.
 */
function fixtureScript(options: FixtureOptions = {}): string {
  const peers = options.peers ?? peersFixture()
  const rooms = options.rooms ?? []
  const roomActionResult = options.roomActionResult ?? { status: 'accepted' }
  const messages = options.messages ?? [betaMessage()]
  const outbox = options.outbox ?? null
  const pairingError = options.pairingError ?? ''
  const routes = options.routes ?? []
  const addedPeer = options.addedPeer ?? null
  const probeResults = options.probeResults ?? []
  return `(() => {
  window.fixtureCalls = []
  window.fixturePeers = ${JSON.stringify(peers)}
  window.fixtureRooms = ${JSON.stringify(rooms)}
  window.fixtureRoomActionResult = ${JSON.stringify(roomActionResult)}
  window.fixtureMessages = ${JSON.stringify(messages)}
  window.fixtureOutbox = ${JSON.stringify(outbox)}
  window.fixtureRoutes = ${JSON.stringify(routes)}
  window.fixturePairingError = ${JSON.stringify(pairingError)}
  window.fixtureAddedPeer = ${JSON.stringify(addedPeer)}
  window.fixtureProbes = ${JSON.stringify(probeResults)}
  const ok = (value) => ({ ok: true, value })
  const fail = (code) => ({ ok: false, error: { code } })
  const record = (method, payload) => { window.fixtureCalls.push({ method, payload }) }
  // The real RPC boundary serializes: hand every read a fresh graph so memoized
  // views recompute exactly as they do against the host.
  const clone = (value) => JSON.parse(JSON.stringify(value))
  const peerOf = (nodeId) => window.fixturePeers.find((peer) => peer.nodeId === nodeId)
  window.fixtureRpc = {
    call: async (_channel, _endpoint, { method, payload }) => {
      const data = payload ?? {}
      switch (method) {
        case 'identity':
          return ok(
            clone(
              window.fixtureIdentity || {
                nodeId: 'im_local',
                actorId: 'human',
                endpoint: 'http://localhost:43120/a2a',
                pairingCode: 'im-id.v1.local-fixture',
                capabilities: { host: true, roomDm: true, relay: true },
              },
            ),
          )
        case 'listPeers':
          return ok(clone(window.fixturePeers))
        case 'listChatPreviews':
          return ok(clone({
            latest: window.fixtureMessages,
            inbound: window.fixtureMessages.filter((message) => message.direction === 'inbound'),
          }))
        case 'listRoomDmPreviews':
          return ok({ latest: [], inbound: [] })
        case 'listMessages':
          return ok(clone(
            window.fixtureMessages.filter(
              (message) =>
                message.peerNodeId === data.peerNodeId && message.actorId === data.actorId,
            ),
          ))
        case 'deleteDm':
          record('deleteDm', payload)
          window.fixtureMessages = window.fixtureMessages.filter(
            (message) =>
              message.peerNodeId !== data.peerNodeId || message.actorId !== data.actorId,
          )
          return ok(true)
        case 'sendDm': {
          record('sendDm', payload)
          const attachments = Array.isArray(data.attachmentIds)
            ? data.attachmentIds.map((id) => ({
                attachmentId: id,
                filename: window.fixtureUploads?.[id]?.filename ?? 'file.bin',
                size: window.fixtureUploads?.[id]?.size ?? 11,
                mime: window.fixtureUploads?.[id]?.mime ?? 'application/octet-stream',
              }))
            : undefined
          const sent = {
            id: 'sent-' + window.fixtureMessages.length,
            peerNodeId: data.peerNodeId,
            actorId: data.actorId,
            direction: 'outbound',
            text: data.text,
            timestamp: new Date().toISOString(),
            status: 'sent',
            ...(attachments?.length ? { attachments } : {}),
          }
          window.fixtureMessages = [sent, ...window.fixtureMessages]
          return ok(sent)
        }
        case 'listRooms':
          return ok(clone(window.fixtureRooms))
        case 'roomAction': {
          record('roomAction', payload)
          if (data.params && data.params.force_local === true) {
            window.fixtureRooms = window.fixtureRooms.filter(
              (room) => !(room.room_id === data.roomId && room.host_node_id === data.hostNodeId),
            )
            return ok({ status: 'accepted', room_id: data.roomId, local_only: true })
          }
          return ok(clone(window.fixtureRoomActionResult))
        }
        case 'listRoomInvites':
        case 'listRoomInbox':
        case 'listHostedRooms':
          return ok([])
        case 'network.get':
          record('network.get', payload)
          return ok(
            window.fixtureNetwork || {
              mode: 'auto',
              listenHost: '127.0.0.1',
              listenPort: 45123,
              publicEndpoint: null,
              advertisedEndpoint: 'http://127.0.0.1:45123/a2a',
              scope: 'loopback_only',
              managedByEnv: { endpoint: false, port: false },
              candidates: [
                {
                  kind: 'tailscale',
                  label: 'Tailscale (laptop.tail.ts.net)',
                  url: 'https://laptop.tail.ts.net/a2a',
                },
              ],
            },
          )
        case 'network.update': {
          record('network.update', payload)
          const nextMode = data.mode || 'auto'
          const nextPublic = data.publicEndpoint === undefined ? null : data.publicEndpoint
          const nextPort = data.port || 45123
          const nextScope =
            nextMode === 'outbound_only'
              ? 'outbound_only'
              : nextPublic
                ? 'direct_https'
                : 'loopback_only'
          const nextEndpoint =
            nextScope === 'outbound_only'
              ? ''
              : nextScope === 'direct_https'
                ? nextPublic
                : 'http://127.0.0.1:' + nextPort + '/a2a'
          window.fixtureNetwork = {
            mode: nextMode,
            listenHost: '127.0.0.1',
            listenPort: nextPort,
            publicEndpoint: nextPublic,
            advertisedEndpoint: nextEndpoint,
            scope: nextScope,
            managedByEnv: { endpoint: false, port: false },
            candidates: window.fixtureNetwork?.candidates || [],
          }
          const nextIdentity = {
            nodeId: 'im_local',
            actorId: 'human',
            endpoint: nextEndpoint,
            pairingCode: 'im-id:v1:refreshed-live',
            listenPort: nextPort,
            publicEndpoint: nextPublic,
            inboundMode: nextMode,
            scope: nextScope,
            managedByEnv: { endpoint: false, port: false },
            capabilities: { host: true, roomDm: true, relay: true },
          }
          window.fixtureIdentity = nextIdentity
          return ok({
            config: window.fixtureNetwork,
            identity: nextIdentity,
          })
        }
        case 'network.probeSelf':
          record('network.probeSelf', payload)
          return ok({
            ok: true,
            endpoint: data.endpoint,
            checkedAt: new Date().toISOString(),
          })
        case 'relayRoutes.list':
          return ok(clone(window.fixtureRoutes))
        case 'relay.status':
          record('relay.status', payload)
          return peerOf(data.nodeId)?.transport?.relayInvalid
            ? fail('unavailable')
            : ok({ url: peerOf(data.nodeId)?.transport?.relayUrl ?? null })
        case 'relay.save':
          record('relay.save', payload)
          if (peerOf(data.nodeId)?.transport) {
            peerOf(data.nodeId).transport.relayUrl = data.url
            delete peerOf(data.nodeId).transport.relayInvalid
          }
          return ok({ url: data.url })
        case 'relay.remove':
          record('relay.remove', payload)
          if (peerOf(data.nodeId)?.transport) {
            peerOf(data.nodeId).transport.relayUrl = null
            delete peerOf(data.nodeId).transport.relayInvalid
          }
          return ok({ url: null })
        case 'updatePeer': {
          record('updatePeer', payload)
          const peer = peerOf(data.nodeId)
          if (!peer) return fail('unknown_peer')
          if (data.enabled !== undefined) peer.enabled = data.enabled
          if (data.displayName !== undefined) {
            if (data.displayName === null) {
              peer.name = peer.originalName || peer.name
              delete peer.customName
            } else {
              peer.customName = data.displayName
              peer.name = data.displayName
            }
          }
          if (data.endpoint !== undefined) peer.endpoint = data.endpoint
          return ok(clone(peer))
        }
        case 'removePeer':
          record('removePeer', payload)
          window.fixturePeers = window.fixturePeers.filter((peer) => peer.nodeId !== data.nodeId)
          return ok({
            removed: true,
            removedRoutes: 0,
            removedRelay: false,
            droppedRoomOutbox: 0,
          })
        case 'addPairing': {
          record('addPairing', payload)
          if (window.fixturePairingError) return fail(window.fixturePairingError)
          if (data.expectedNodeId) return ok(clone(peerOf(data.expectedNodeId)))
          const created = clone(
            window.fixtureAddedPeer ?? {
              nodeId: 'im_new',
              name: 'New Peer',
              originalName: 'New Peer',
              endpoint: 'https://new.example.test/a2a',
              actors: ['main'],
              enabled: true,
              transport: { mode: 'direct' },
              health: { status: 'unknown' },
              outbox: { dmQueued: 0, dmFailed: 0, roomPending: 0, relayQueued: 0 },
            },
          )
          window.fixturePeers = [
            ...window.fixturePeers.filter((peer) => peer.nodeId !== created.nodeId),
            created,
          ]
          return ok(clone(created))
        }
        case 'probePeer': {
          record('probePeer', payload)
          const peer = peerOf(data.nodeId)
          if (!peer) return fail('unknown_peer')
          const now = new Date().toISOString()
          const result = window.fixtureProbes.length
            ? clone(window.fixtureProbes.shift())
            : {
                nodeId: peer.nodeId,
                ok: peer.enabled !== false,
                status: peer.enabled === false ? 'disabled' : 'online',
                checkedAt: now,
                transportMode: peer.transport?.mode ?? 'direct',
              }
          if (result.ok) {
            peer.health = { status: 'online', lastVerifiedAt: result.checkedAt ?? now }
          } else if (result.status === 'disabled') {
            peer.health = { status: 'disabled' }
          } else {
            peer.health = {
              status: 'degraded',
              lastError: result.error ?? 'unreachable',
              lastErrorAt: result.checkedAt ?? now,
            }
          }
          return ok(clone(result))
        }
        case 'outbox.summary':
          return ok(clone(
            window.fixtureOutbox ?? {
              totals: { dmQueued: 0, dmFailed: 0, roomPending: 0, relayQueued: 0 },
              byPeer: [],
            },
          ))
        case 'outbox.flush':
          record('outbox.flush', payload)
          return ok({ triggered: true })
        case 'outbox.dropFailed':
          record('outbox.dropFailed', payload)
          return ok({ removed: 3 })
        case 'deleteRoomDm':
          record('deleteRoomDm', payload)
          return ok(true)
        case 'sendRoomDm':
          record('sendRoomDm', payload)
          return ok({
            ...data,
            direction: 'outbound',
            status: 'sent',
            timestamp: new Date().toISOString(),
          })
        case 'listRoomDmMessages':
          return ok([])
        default:
          return ok([])
      }
    },
  }
})()`
}

async function compileSlots() {
  const [host, client] = await Promise.all([
    build({
      stdin: { contents: mountSlots, resolveDir: web },
      bundle: true,
      write: false,
    }),
    build({
      entryPoints: [path.join(here, '../src/client/index.tsx')],
      bundle: true,
      jsx: 'automatic',
      target: 'chrome120',
      format: 'cjs',
      external: ['react', 'react/jsx-runtime', 'react-dom'],
      outfile: path.join(here, 'peer-management.js'),
      write: false,
    }),
  ])
  const css = client.outputFiles.find((file) => file.path.endsWith('.css'))!.text
  const js = client.outputFiles.find((file) => file.path.endsWith('.js'))!.text
  return {
    host: host.outputFiles[0]!.text,
    artifact: `window.__ModuleLoader__.load({ factory(require) {
      const module = { exports: {} }
      const exports = module.exports
      const __COWORKER_UI_CSS__ = ${JSON.stringify(css)}
      ${js}
      return module.exports
    } })`,
  }
}

let prepared: Promise<{ host: string; artifact: string }> | undefined

/** Compile the real plugin client once; every case mounts its own browser page. */
function slots() {
  prepared ??= compileSlots()
  return prepared
}

type FixtureCall = { method: string; payload?: unknown }

async function fixtureCalls(page: Page): Promise<FixtureCall[]> {
  return page.evaluate(() => [
    ...((window as unknown as { fixtureCalls?: FixtureCall[] }).fixtureCalls ?? []),
  ])
}

async function payloadsOf(page: Page, method: string): Promise<unknown[]> {
  const calls = await fixtureCalls(page)
  return calls.filter((call) => call.method === method).map((call) => call.payload)
}

/** A short poll for state the snapshot reload delivers asynchronously. */
function poll<T>(read: () => T | Promise<T>) {
  return expect.poll(read, { timeout: 8_000 })
}

function peerRow(page: Page, nodeId: string): Locator {
  return page.getByRole('listitem').filter({ hasText: nodeId }).first()
}

async function clickPeerMenuAction(page: Page, nodeId: string, actionKey: string) {
  await peerRow(page, nodeId).getByRole('button', { name: 'peers.moreActions' }).click()
  await page.getByRole('menuitem', { name: actionKey }).click()
}

async function expectText(locator: Locator, text: string) {
  await poll(() => locator.textContent()).toContain(text)
}

async function openPanel(fixture: string): Promise<{ browser: Browser; page: Page }> {
  const { host, artifact } = await slots()
  const browser = (await chromium.launch({
    executablePath: chromium.executablePath(),
  })) as Browser
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } })
  page.setDefaultTimeout(10_000)
  await page.setContent('<div id="main" style="height:980px"></div>')
  await page.addScriptTag({ content: fixture })
  await page.addScriptTag({ content: host })
  await page.addScriptTag({ content: artifact })
  await page.getByRole('region', { name: 'title', exact: true }).waitFor()
  return { browser, page }
}

/** Open the identity & network section that hosts the connected-peer list. */
async function openGovernance(page: Page, count = 4) {
  const nodes = page.getByRole('button', { name: 'conversations.nodes' })
  await nodes.waitFor()
  await nodes.click()
  await poll(() => page.getByRole('button', { name: `peers.filter.all ${count}` }).count()).toBe(1)
}

it.skipIf(!ready)(
  'renders the connected-peer rows and filters them by status and query',
  async () => {
    const { browser, page } = await openPanel(fixtureScript())
    try {
      await openGovernance(page)
      const editName = page.getByRole('button', { name: 'peers.editName' })
      await poll(() => editName.count()).toBe(4)

      // Every row carries its passive health and transport state.
      await expectText(peerRow(page, 'im_alpha'), 'peers.health.online')
      await expectText(peerRow(page, 'im_alpha'), 'peers.verifiedAt')
      await expectText(peerRow(page, 'im_beta'), 'peers.health.degraded')
      await expectText(peerRow(page, 'im_beta'), 'peers.error.unreachable')
      await expectText(peerRow(page, 'im_gamma'), 'peers.health.disabled')
      await expectText(peerRow(page, 'im_gamma'), 'peers.transport.disabled')
      await expectText(peerRow(page, 'im_delta'), 'peers.health.unknown')

      // The chips count every row once.
      expect(await page.getByRole('button', { name: 'peers.filter.all 4' }).count()).toBe(1)
      expect(await page.getByRole('button', { name: 'peers.filter.online 1' }).count()).toBe(1)
      expect(await page.getByRole('button', { name: 'peers.filter.attention 1' }).count()).toBe(1)
      expect(await page.getByRole('button', { name: 'peers.filter.disabled 1' }).count()).toBe(1)

      // The disabled chip narrows the list to the disabled row.
      await page.getByRole('button', { name: 'peers.filter.disabled 1' }).click()
      await poll(() => editName.count()).toBe(1)
      await expectText(peerRow(page, 'im_gamma'), 'peers.health.disabled')
      expect(await peerRow(page, 'im_alpha').count()).toBe(0)
      expect(await peerRow(page, 'im_beta').count()).toBe(0)
      expect(await page.getByText('peers.filterEmpty', { exact: true }).count()).toBe(0)

      // Search combines with the active filter; a mismatch offers to clear both.
      const search = page.getByRole('searchbox', { name: 'peers.search' })
      await search.fill('delta')
      await poll(() => page.getByText('peers.filterEmpty', { exact: true }).count()).toBe(1)
      await page.getByRole('button', { name: 'peers.clearFilters' }).click()
      await poll(() => editName.count()).toBe(4)
      expect(
        await page.getByRole('button', { name: 'peers.filter.all 4' }).getAttribute('aria-pressed'),
      ).toBe('true')

      // Search matches either the node id or the display name.
      await search.fill('im_delta')
      await poll(() => editName.count()).toBe(1)
      await expectText(peerRow(page, 'im_delta'), 'peers.health.unknown')
      expect(await peerRow(page, 'im_alpha').count()).toBe(0)
      await search.fill('beta node')
      await poll(() => editName.count()).toBe(1)
      await expectText(peerRow(page, 'im_beta'), 'peers.health.degraded')
      await search.fill('')
      await poll(() => editName.count()).toBe(4)
    } finally {
      await browser.close()
    }
  },
  30_000,
)

it.skipIf(!ready)(
  'saves a local display name and shows it as the direct-chat title',
  async () => {
    const { browser, page } = await openPanel(fixtureScript())
    try {
      await openGovernance(page)
      await peerRow(page, 'im_beta').getByRole('button', { name: 'peers.editName' }).click()
      const nameInput = page.getByRole('textbox', { name: 'peers.detail.nameLabel' })
      await nameInput.waitFor()
      await poll(() => nameInput.evaluate((node) => node === document.activeElement)).toBe(true)
      await nameInput.fill('Renamed Beta')
      await page.getByRole('button', { name: 'peers.detail.save' }).click()

      await poll(async () => (await payloadsOf(page, 'updatePeer')).length).toBe(1)
      expect(await payloadsOf(page, 'updatePeer')).toContainEqual({
        nodeId: 'im_beta',
        displayName: 'Renamed Beta',
      })
      await expectText(peerRow(page, 'im_beta'), 'Renamed Beta')

      // The settings surface owns the whole panel, so returning to the chat
      // list is an explicit navigation step.
      await page.getByRole('button', { name: 'governance.backToChats' }).click()
      const directRow = page
        .locator('button[data-kind="direct"]')
        .filter({ hasText: 'Renamed Beta' })
      await poll(() => directRow.count()).toBe(1)
      await directRow.click()
      await page.getByRole('heading', { name: 'Renamed Beta' }).waitFor()
      await page.getByRole('textbox', { name: 'chat.message' }).waitFor()

      // The relay peer picker uses the same effective name.
      await openGovernance(page)
      await clickPeerMenuAction(page, 'im_beta', 'peers.relay')
      const combobox = page.getByRole('combobox', { name: 'chat.peer' })
      await combobox.waitFor()
      expect(await combobox.inputValue()).toBe('Renamed Beta')
    } finally {
      await browser.close()
    }
  },
  30_000,
)

it.skipIf(!ready)(
  'deletes a direct chat and reopens it from the peer row actor chip',
  async () => {
    const { browser, page } = await openPanel(fixtureScript())
    try {
      const directory = page.getByRole('complementary', { name: 'conversations.title' })
      const betaRow = directory.locator('button[data-kind="direct"]').filter({
        hasText: 'Beta Node',
      })
      await betaRow.waitFor()
      await betaRow.click()
      await page.getByRole('textbox', { name: 'chat.message' }).waitFor()

      // Delete the chat from its conversation menu.
      const betaControls = directory.locator('li').filter({ hasText: 'Beta Node' })
      await betaControls.getByRole('button', { name: 'conversations.moreFor' }).click()
      await page.getByRole('menuitem', { name: 'conversations.delete' }).click()
      const confirm = page.getByRole('group', { name: 'conversations.deleteConfirm' })
      await confirm.getByRole('button', { name: 'conversations.deleteAction' }).click()
      await poll(() => betaRow.count()).toBe(0)
      expect(await directory.locator('button[data-kind="direct"]').count()).toBe(3)
      await poll(async () => (await payloadsOf(page, 'deleteDm')).length).toBe(1)
      expect(await payloadsOf(page, 'deleteDm')).toContainEqual({
        peerNodeId: 'im_beta',
        actorId: 'beta',
      })

      // Re-opening from the peer row restores the chat and clears the hidden marker.
      await openGovernance(page)
      await peerRow(page, 'im_beta').getByRole('button', { name: 'peers.openChatWith' }).click()
      await page.getByRole('heading', { name: 'Beta Node' }).waitFor()
      await page.getByRole('textbox', { name: 'chat.message' }).waitFor()
      await poll(() => betaRow.count()).toBe(1)
    } finally {
      await browser.close()
    }
  },
  30_000,
)

it.skipIf(!ready)(
  'disables a peer from its row and pauses sending in its direct chat',
  async () => {
    const { browser, page } = await openPanel(fixtureScript())
    try {
      await openGovernance(page)
      const toggle = peerRow(page, 'im_beta').getByRole('switch', {
        name: 'peers.detail.enableTitle',
      })
      expect(await toggle.isChecked()).toBe(true)
      await toggle.focus()
      await page.keyboard.press('Space')

      await poll(async () => (await payloadsOf(page, 'updatePeer')).length).toBe(1)
      expect(await payloadsOf(page, 'updatePeer')).toContainEqual({
        nodeId: 'im_beta',
        enabled: false,
      })
      await poll(() => toggle.isChecked()).toBe(false)
      await expectText(peerRow(page, 'im_beta'), 'peers.transport.disabled')

      // The direct chat keeps its history but locks the composer behind a
      // re-enable banner; the chat list is one explicit navigation step away.
      await page.getByRole('button', { name: 'governance.backToChats' }).click()
      const directory = page.getByRole('complementary', { name: 'conversations.title' })
      const betaChat = directory
        .locator('button[data-kind="direct"]')
        .filter({ hasText: 'Beta Node' })
      await expectText(betaChat, 'peers.status.disabled')
      await betaChat.click()
      const composer = page.locator('[data-cw-inline-editor]')
      await composer.waitFor()
      await poll(() => composer.getAttribute('aria-readonly')).toBe('true')
      expect(await page.getByRole('button', { name: 'chat.send' }).isDisabled()).toBe(true)
      const banner = page.getByRole('complementary', {
        name: 'conversations.peerDisabled.title',
      })
      await banner.waitFor()

      // The banner's re-enable entry sends an enabled=true update and unlocks the composer.
      await banner.getByRole('button', { name: 'conversations.peerDisabled.enable' }).click()
      await poll(async () => (await payloadsOf(page, 'updatePeer')).length).toBe(2)
      expect(await payloadsOf(page, 'updatePeer')).toContainEqual({
        nodeId: 'im_beta',
        enabled: true,
      })
      await poll(() => banner.count()).toBe(0)
      await poll(() => composer.getAttribute('aria-readonly')).toBe(null)
    } finally {
      await browser.close()
    }
  },
  30_000,
)

it.skipIf(!ready)(
  'keeps the refresh-pairing input and shows peer_mismatch inline',
  async () => {
    const { browser, page } = await openPanel(fixtureScript({ pairingError: 'peer_mismatch' }))
    try {
      await openGovernance(page)
      await peerRow(page, 'im_beta').getByRole('button', { name: 'peers.details' }).click()
      const drawer = page.getByRole('dialog', { name: 'Beta Node' })
      await drawer.waitFor()
      await drawer.getByRole('tab', { name: 'peers.drawer.tabIdentity' }).click()
      const codeInput = drawer.getByRole('textbox', {
        name: 'peers.detail.refreshPlaceholder',
      })
      await codeInput.fill('im-id.v1.refresh-fixture')
      await drawer.getByRole('button', { name: 'peers.detail.refreshSubmit' }).click()

      const alert = drawer.getByRole('alert')
      await alert.waitFor()
      await poll(() => alert.textContent()).toBe('error.peer_mismatch')
      expect(await codeInput.inputValue()).toBe('im-id.v1.refresh-fixture')
      await poll(async () => (await payloadsOf(page, 'addPairing')).length).toBe(1)
      expect(await payloadsOf(page, 'addPairing')).toContainEqual({
        code: 'im-id.v1.refresh-fixture',
        expectedNodeId: 'im_beta',
      })
    } finally {
      await browser.close()
    }
  },
  30_000,
)

it.skipIf(!ready)(
  'confirms unbind with purge unchecked and returns focus to the trigger',
  async () => {
    const { browser, page } = await openPanel(fixtureScript())
    try {
      await openGovernance(page)
      await peerRow(page, 'im_delta').getByRole('button', { name: 'peers.details' }).click()
      const drawer = page.getByRole('dialog', { name: 'Delta Node' })
      await drawer.waitFor()
      const trigger = drawer.getByRole('button', { name: 'peers.unbind' })
      await trigger.click()
      const dialog = page.getByRole('dialog', { name: 'peers.unbind.title' })
      await dialog.waitFor()
      const purge = dialog.getByRole('checkbox', { name: 'peers.unbind.purgeLabel' })
      expect(await purge.isChecked()).toBe(false)
      await expectText(dialog, 'peers.unbind.impactTitle')
      const cancel = dialog.getByRole('button', { name: 'peers.unbind.cancel' })
      await poll(() => cancel.evaluate((node) => node === document.activeElement)).toBe(true)

      // Pressing Escape closes only the top-layer ConfirmDialog and keeps the Drawer open.
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      expect(await drawer.isVisible()).toBe(true)
      await poll(() => trigger.evaluate((node) => node === document.activeElement)).toBe(true)

      // Confirming without the checkbox removes the peer but keeps local history.
      await trigger.click()
      await dialog.waitFor()
      expect(await purge.isChecked()).toBe(false)
      await dialog.getByRole('button', { name: 'peers.unbind.confirm' }).click()
      await dialog.waitFor({ state: 'hidden' })
      await drawer.waitFor({ state: 'hidden' })
      await poll(async () => (await payloadsOf(page, 'removePeer')).length).toBe(1)
      const [removed] = await payloadsOf(page, 'removePeer')
      expect(removed).toMatchObject({ nodeId: 'im_delta' })
      expect((removed as { purgeDmHistory?: boolean }).purgeDmHistory).not.toBe(true)
      await poll(() => page.getByRole('button', { name: 'peers.editName' }).count()).toBe(3)
    } finally {
      await browser.close()
    }
  },
  30_000,
)

it.skipIf(!ready)(
  'jumps to the relay section with the peer preselected',
  async () => {
    const { browser, page } = await openPanel(fixtureScript())
    try {
      await openGovernance(page)
      await clickPeerMenuAction(page, 'im_delta', 'peers.relay')

      await poll(() => page.getByText('relay.title', { exact: true }).count()).toBe(1)
      expect(
        await page.getByRole('button', { name: 'governance.relay' }).getAttribute('aria-current'),
      ).toBe('page')
      const combobox = page.getByRole('combobox', { name: 'chat.peer' })
      await combobox.waitFor()
      expect(await combobox.inputValue()).toBe('Delta Node')
      await poll(async () =>
        (await payloadsOf(page, 'relay.status')).some(
          (payload) => (payload as { nodeId?: string } | undefined)?.nodeId === 'im_delta',
        ),
      ).toBe(true)
    } finally {
      await browser.close()
    }
  },
  30_000,
)

it.skipIf(!ready)(
  'offers pairing from the empty relay section of a zero-peer node',
  async () => {
    const { browser, page } = await openPanel(fixtureScript({ peers: [], messages: [] }))
    try {
      const relayNav = page.getByRole('button', { name: 'governance.relay' })
      await relayNav.waitFor()
      await relayNav.click()

      const empty = page.getByText('route.empty', { exact: true })
      await poll(() => empty.count()).toBe(1)
      await page.getByRole('button', { name: 'route.goPairing' }).click()

      const importBox = page.locator('textarea[data-pairing-import]')
      await importBox.waitFor()
      await poll(() => importBox.evaluate((node) => node === document.activeElement)).toBe(true)
      await poll(() => page.getByText('peers.empty', { exact: true }).count()).toBe(1)
      expect(
        await page
          .getByRole('button', { name: 'governance.identity' })
          .getAttribute('aria-current'),
      ).toBe('page')
    } finally {
      await browser.close()
    }
  },
  30_000,
)

it.skipIf(!ready)(
  'summarizes outbox backlog and confirms its retry and cleanup operations',
  async () => {
    const outbox = {
      totals: { dmQueued: 5, dmFailed: 3, roomPending: 2, relayQueued: 4 },
      byPeer: [
        {
          nodeId: 'im_beta',
          name: 'Beta Node',
          dmQueued: 5,
          dmFailed: 3,
          roomPending: 2,
          relayQueued: 4,
          nextAttemptAt: at(30_000),
          lastError: 'unreachable',
        },
      ],
    }
    const { browser, page } = await openPanel(fixtureScript({ outbox }))
    try {
      await openGovernance(page)
      await page.getByRole('button', { name: 'governance.relay' }).click()
      const retryNow = page.getByRole('button', { name: 'outbox.retryNow' })
      await retryNow.waitFor()

      const metric = (label: string) =>
        page.getByText(label, { exact: true }).locator('..').textContent()
      expect((await metric('outbox.metric.dmQueued')) ?? '').toContain('5')
      expect((await metric('outbox.metric.dmFailed')) ?? '').toContain('3')
      expect((await metric('outbox.metric.roomPending')) ?? '').toContain('2')
      expect((await metric('outbox.metric.relayQueued')) ?? '').toContain('4')
      await expectText(page.getByRole('listitem').filter({ hasText: 'im_beta' }), 'outbox.peer')

      await retryNow.click()
      await poll(async () => (await payloadsOf(page, 'outbox.flush')).length).toBe(1)
      expect(await payloadsOf(page, 'outbox.flush')).toContainEqual({})

      await page.getByRole('button', { name: 'outbox.dropFailed' }).click()
      const dialog = page.getByRole('dialog', { name: 'outbox.dropTitle' })
      await dialog.waitFor()
      await dialog.getByRole('button', { name: 'outbox.dropConfirm' }).click()
      await dialog.waitFor({ state: 'hidden' })
      await poll(async () => (await payloadsOf(page, 'outbox.dropFailed')).length).toBe(1)
      expect(await payloadsOf(page, 'outbox.dropFailed')).toContainEqual({})
    } finally {
      await browser.close()
    }
  },
  30_000,
)

it.skipIf(!ready)(
  'updates unbind impact for purge state and lets a corrupt relay credential be cleared directly',
  async () => {
    const peers = peersFixture()
    peers[1]!['transport'] = { mode: 'relay', relayInvalid: true }
    const { browser, page } = await openPanel(fixtureScript({ peers }))
    try {
      await openGovernance(page)
      // Unbind impact lists relayQueued and only includes dmFailed when purge is checked.
      await clickPeerMenuAction(page, 'im_beta', 'peers.unbind')
      const dialog = page.getByRole('dialog', { name: 'peers.unbind.title' })
      await dialog.waitFor()
      await expectText(dialog, 'peers.unbind.relayQueued')
      await expectText(dialog, 'peers.unbind.relayInvalid')
      expect(await dialog.textContent()).not.toContain('peers.unbind.dmFailed')
      const purge = dialog.getByRole('checkbox', { name: 'peers.unbind.purgeLabel' })
      await purge.click()
      await expectText(dialog, 'peers.unbind.dmFailed')
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })

      // Navigating to Relay for a peer with a corrupt credential exposes the notice and direct reset.
      await clickPeerMenuAction(page, 'im_beta', 'peers.relay')
      await poll(() => page.getByText('relay.invalidNotice', { exact: true }).count()).toBe(1)
      const removeButton = page.getByRole('button', { name: 'relay.remove' })
      await removeButton.waitFor()
      await removeButton.click()
      await poll(async () => (await payloadsOf(page, 'relay.remove')).length).toBe(1)
      expect(await payloadsOf(page, 'relay.remove')).toContainEqual({ nodeId: 'im_beta' })
    } finally {
      await browser.close()
    }
  },
  30_000,
)

it.skipIf(!ready)(
  'keeps pairing open on 0->1 Enter submit and probes unauthorized then re-checks to online',
  async () => {
    const addedPeer = {
      nodeId: 'im_coworker',
      name: 'CoWorker Node',
      originalName: 'CoWorker Node',
      endpoint: 'https://coworker.example.test/a2a',
      actors: ['main'],
      enabled: true,
      transport: { mode: 'direct' },
      health: { status: 'unknown' },
      outbox: { dmQueued: 0, dmFailed: 0, roomPending: 0, relayQueued: 0 },
    }
    const { browser, page } = await openPanel(
      fixtureScript({
        peers: [],
        messages: [],
        addedPeer,
        probeResults: [
          {
            nodeId: 'im_coworker',
            ok: false,
            status: 'degraded',
            error: 'unauthorized',
            checkedAt: at(0),
            transportMode: 'direct',
          },
          {
            nodeId: 'im_coworker',
            ok: true,
            status: 'online',
            checkedAt: at(1000),
            transportMode: 'direct',
          },
        ],
      }),
    )
    try {
      await page.locator('[data-peers-open-pairing]').click()
      const importBox = page.locator('textarea[data-pairing-import]')
      await importBox.waitFor()
      await importBox.fill('im-id:v1:coworker-fixture\n')
      expect(await importBox.inputValue()).toBe('im-id:v1:coworker-fixture')
      await importBox.press('Enter')

      await poll(async () => (await payloadsOf(page, 'addPairing')).length).toBe(1)
      expect(await payloadsOf(page, 'addPairing')).toContainEqual({
        code: 'im-id:v1:coworker-fixture',
      })
      await poll(async () => (await payloadsOf(page, 'probePeer')).length).toBe(1)
      // Pairing dialog stays open after 0 -> 1 pairing so the instant probe result is visible.
      expect(await importBox.isVisible()).toBe(true)
      await page.getByText('peers.probe.unauthorized', { exact: true }).waitFor()
      await page.getByRole('button', { name: 'peers.probe.retry' }).click()
      await poll(async () => (await payloadsOf(page, 'probePeer')).length).toBe(2)
      await page.getByText('peers.probe.online', { exact: true }).waitFor()
      await page.keyboard.press('Escape')
      await expectText(peerRow(page, 'im_coworker'), 'peers.health.online')
    } finally {
      await browser.close()
    }
  },
  30_000,
)

it.skipIf(!ready)(
  'resets governance section on sidebar start-direct and keeps a start-chat CTA when all DMs are deleted',
  async () => {
    const betaOnly = [peersFixture()[1]!]
    const { browser, page } = await openPanel(fixtureScript({ peers: betaOnly }))
    try {
      await openGovernance(page, 1)
      await page.getByRole('button', { name: 'governance.relay' }).click()
      await poll(() => page.getByText('relay.title', { exact: true }).count()).toBe(1)
      await page.getByRole('button', { name: 'governance.backToChats' }).click()

      const directory = page.getByRole('complementary', { name: 'conversations.title' })
      await directory.getByRole('button', { name: 'conversations.startDirect' }).click()
      const importBox = page.locator('textarea[data-pairing-import]')
      await importBox.waitFor()
      expect(await importBox.isVisible()).toBe(true)
      await page.keyboard.press('Escape')
      expect(
        await page
          .getByRole('button', { name: 'governance.identity' })
          .getAttribute('aria-current'),
      ).toBe('page')

      await page.getByRole('button', { name: 'governance.backToChats' }).click()
      await directory.getByRole('button', { name: 'conversations.moreFor' }).first().click()
      await page.getByRole('menuitem', { name: 'conversations.delete' }).click()
      const confirm = page.getByRole('group', { name: 'conversations.deleteConfirm' })
      await confirm.waitFor()
      await confirm.getByRole('button', { name: 'conversations.deleteAction', exact: true }).click()
      await poll(() => directory.locator('button[data-kind="direct"]').count()).toBe(0)

      const startButton = directory.getByRole('button', { name: 'conversations.startDirect' })
      await startButton.waitFor()
      await startButton.click()
      await importBox.waitFor()
      expect(await importBox.isVisible()).toBe(true)
      await page.keyboard.press('Escape')
      expect(
        await page
          .getByRole('button', { name: 'governance.identity' })
          .getAttribute('aria-current'),
      ).toBe('page')
    } finally {
      await browser.close()
    }
  },
  30_000,
)

it.skipIf(!ready)(
  'probes connectivity from a peer row and surfaces queued delivery-blocked guidance in direct chat',
  async () => {
    const peers = peersFixture()
    peers[1]!['health'] = {
      status: 'degraded',
      lastError: 'unauthorized',
      lastErrorAt: at(-MINUTE),
    }
    const messages = [
      {
        id: 'msg-queued-1',
        peerNodeId: 'im_beta',
        actorId: 'beta',
        direction: 'outbound',
        text: 'Waiting for mutual pairing',
        timestamp: at(-MINUTE),
        status: 'queued',
      },
    ]
    const { browser, page } = await openPanel(
      fixtureScript({
        peers,
        messages,
        probeResults: [
          {
            nodeId: 'im_beta',
            ok: true,
            status: 'online',
            checkedAt: at(0),
            transportMode: 'direct',
          },
        ],
      }),
    )
    try {
      const directory = page.getByRole('complementary', { name: 'conversations.title' })
      const betaChat = directory
        .locator('button[data-kind="direct"]')
        .filter({ hasText: 'Beta Node' })
      await betaChat.waitFor()
      await betaChat.click()

      const banner = page.getByRole('complementary', {
        name: 'conversations.deliveryBlocked.title',
      })
      await banner.waitFor()
      await expectText(banner, 'conversations.deliveryBlocked.unauthorized')
      await banner.getByRole('button', { name: 'conversations.deliveryBlocked.action' }).click()
      expect(
        await page
          .getByRole('button', { name: 'governance.identity' })
          .getAttribute('aria-current'),
      ).toBe('page')

      await peerRow(page, 'im_beta').getByRole('button', { name: 'peers.probe' }).click()
      await poll(async () => (await payloadsOf(page, 'probePeer')).length).toBe(1)
      expect(await payloadsOf(page, 'probePeer')).toContainEqual({ nodeId: 'im_beta' })
      await expectText(peerRow(page, 'im_beta'), 'peers.health.online')

      await page.getByRole('button', { name: 'governance.backToChats' }).click()
      await betaChat.click()
      await poll(() => banner.count()).toBe(0)
    } finally {
      await browser.close()
    }
  },
  30_000,
)

it.skipIf(!ready)(
  'hides normal DM status noise, omits deliveryHelp, and sends a DM attachment from the unified composer',
  async () => {
    const peers = [peersFixture()[0]!]
    const messages = [
      {
        id: 'dm-in-1',
        peerNodeId: 'im_alpha',
        actorId: 'alpha',
        direction: 'inbound',
        text: 'Hello from Alpha',
        timestamp: at(-4 * MINUTE),
        status: 'received',
      },
      {
        id: 'dm-out-sent',
        peerNodeId: 'im_alpha',
        actorId: 'alpha',
        direction: 'outbound',
        text: 'Delivered text',
        timestamp: at(-3 * MINUTE),
        status: 'sent',
      },
      {
        id: 'dm-out-queued',
        peerNodeId: 'im_alpha',
        actorId: 'alpha',
        direction: 'outbound',
        text: 'Queued text',
        timestamp: at(-2 * MINUTE),
        status: 'queued',
      },
      {
        id: 'dm-out-failed',
        peerNodeId: 'im_alpha',
        actorId: 'alpha',
        direction: 'outbound',
        text: 'Failed text',
        timestamp: at(-MINUTE),
        status: 'failed',
      },
    ]
    const { browser, page } = await openPanel(fixtureScript({ peers, messages }))
    try {
      await page.evaluate(() => {
        const w = window as unknown as {
          fixtureUploads?: Record<string, { filename: string; size: number; mime: string }>
          fetch: typeof fetch
        }
        w.fixtureUploads = {}
        const originalFetch = w.fetch.bind(window)
        w.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          if (url.includes('coworker-im-dm-upload')) {
            const parsed = new URL(url, 'http://localhost')
            const filename = parsed.searchParams.get('filename') ?? 'notes.txt'
            const mime = parsed.searchParams.get('mime') || 'text/plain'
            const body = init?.body as Blob | undefined
            const size = body?.size ?? 11
            w.fixtureUploads!['att_dm_fixture'] = { filename, size, mime }
            return new Response(
              JSON.stringify({
                attachment_id: 'att_dm_fixture',
                filename,
                media_type: mime,
                size,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            )
          }
          return originalFetch(input, init)
        }
      })

      const directory = page.getByRole('complementary', { name: 'conversations.title' })
      const alphaChat = directory
        .locator('button[data-kind="direct"]')
        .filter({ hasText: 'Alpha Node' })
      await alphaChat.waitFor()
      await alphaChat.click()

      const detail = page.locator('[data-cw-im-detail]')
      await detail.getByText('Delivered text', { exact: true }).waitFor()
      // Normal received/sent messages omit status labels; only queued and failed remain visible.
      expect(await detail.getByText('status.received', { exact: true }).count()).toBe(0)
      expect(await detail.getByText('status.sent', { exact: true }).count()).toBe(0)
      expect(await detail.getByText('status.queued', { exact: true }).count()).toBe(1)
      expect(await detail.getByText('status.failed', { exact: true }).count()).toBe(1)
      // Permanent transport-jargon hint beneath the DM composer is removed.
      expect(await detail.getByText('chat.deliveryHelp', { exact: true }).count()).toBe(0)

      // Unified composer exposes the attach button and sends an attachment-only DM.
      const attachButton = page.getByRole('button', { name: 'rooms.chat.attach' })
      await attachButton.waitFor()
      const fileInput = page.locator('input[type="file"]')
      await fileInput.setInputFiles({
        name: 'notes.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('hello world'),
      })
      const sendButton = page.getByRole('button', { name: 'chat.send' })
      await poll(() => sendButton.isDisabled()).toBe(false)
      await sendButton.click()

      await poll(async () => (await payloadsOf(page, 'sendDm')).length).toBe(1)
      expect(await payloadsOf(page, 'sendDm')).toContainEqual({
        peerNodeId: 'im_alpha',
        actorId: 'alpha',
        text: '',
        attachmentIds: ['att_dm_fixture'],
      })
      await page.getByText('notes.txt', { exact: true }).waitFor()
    } finally {
      await browser.close()
    }
  },
  30_000,
)

it.skipIf(!ready)(
  'shows zero-network local pairing preview and applies Tailscale HTTPS settings live without restart',
  async () => {
    const { browser, page } = await openPanel(fixtureScript({ peers: [], messages: [] }))
    try {
      // Zero-network local preview warns on a loopback-only invite before submit.
      const loopbackInvite =
        'im-pair:v1:' +
        Buffer.from(
          JSON.stringify({
            v: 1,
            card: {
              name: 'Local Aster',
              description: '',
              version: '0.6.0',
              url: 'http://127.0.0.1:8000/a2a',
              protocolVersion: '0.3.0',
              capabilities: {
                extensions: [
                  {
                    uri: 'urn:virtualbeings:im-proto:v1',
                    params: {
                      node_id: 'im_preview12345',
                      public_key: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefg',
                      actors: ['main'],
                      endpoints: ['http://127.0.0.1:8000/a2a'],
                    },
                  },
                ],
              },
            },
            token_id: 'pair_1234567890abcdef',
            token_secret: 'secret',
            expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
          }),
          'utf8',
        ).toString('base64url')

      await page.locator('[data-peers-open-pairing]').click()
      const importBox = page.locator('textarea[data-pairing-import]')
      await importBox.waitFor()
      await importBox.fill(loopbackInvite)
      const preview = page.locator('[data-pairing-preview="loopback_only"]')
      await preview.waitFor()
      await preview.getByText('Local Aster', { exact: true }).waitFor()
      await preview.getByText('peers.preview.warning.loopback_only', { exact: true }).waitFor()
      expect((await payloadsOf(page, 'addPairing')).length).toBe(0)
      await page.keyboard.press('Escape')

      // Open local network Drawer from top node card, select Tailscale candidate, self-probe, and save live.
      await page.locator('[data-network-config-toggle]').click()
      const panel = page.locator('[data-network-config-panel]')
      await panel.waitFor()
      await panel.getByRole('button', { name: 'Tailscale (laptop.tail.ts.net)' }).click()
      await panel.locator('[data-network-probe-self]').click()
      await panel.getByText('peers.network.probeOk', { exact: true }).waitFor()

      await page.locator('[data-network-save]').click()
      await poll(async () => (await payloadsOf(page, 'network.update')).length).toBe(1)
      expect(await payloadsOf(page, 'network.update')).toContainEqual({
        mode: 'direct_https',
        publicEndpoint: 'https://laptop.tail.ts.net/a2a',
      })
      await page
        .locator('[data-network-reachability]')
        .first()
        .getByText('peers.network.scopeDirect', { exact: true })
        .waitFor()
    } finally {
      await browser.close()
    }
  },
  30_000,
)

function remoteRoomFixture(
  roomId: string,
  hostNodeId: string,
  name: string,
): Record<string, unknown> {
  return {
    room_id: roomId,
    host_node_id: hostNodeId,
    name,
    kind: 'group',
    owner_member_id: `owner@${hostNodeId}`,
    announcement_version: 0,
    extensions: {},
    tags: [],
    members: [
      {
        member_id: `owner@${hostNodeId}`,
        actor: 'owner',
        node_id: hostNodeId,
        role: 'owner',
        tag_ids: [],
        history_visible_from_seq: 1,
        last_read_seq: 0,
      },
      {
        member_id: 'human@im_local',
        actor: 'human',
        node_id: 'im_local',
        role: 'member',
        tag_ids: [],
        history_visible_from_seq: 1,
        last_read_seq: 0,
      },
    ],
    members_visible: true,
    allow_member_dm: false,
    read_receipts_enabled: true,
    post_policy: 'all',
    invite_policy: 'admins_only',
    allow_comments: true,
    allow_multi_hop: true,
    slow_mode_seconds: 0,
    voice_speak_policy: 'all',
    max_attachment_bytes: 1024 * 1024,
    latest_seq: 0,
    latest_event_seq: 0,
    room_state_version: 1,
    updated_at: NOW,
    actor: 'human',
    role: 'member',
    member_count: 2,
    history_visible_from_seq: 1,
    self_tag_ids: [],
    visible_rooms: [],
    messages: [],
    reachable: true,
    sync_after_seq: 0,
    sync_after_event_seq: 0,
  }
}

it.skipIf(!ready)(
  'lists all four room-relationship impacts in the peer unbind confirmation dialog',
  async () => {
    const peers = peersFixture().map((peer) =>
      peer.nodeId === 'im_alpha'
        ? {
            ...peer,
            rooms: {
              hostedMemberRooms: 2,
              hostedOwnerRooms: 1,
              remoteHostedRooms: 3,
              remoteOwnedRooms: 1,
            },
          }
        : peer,
    )
    const { browser, page } = await openPanel(fixtureScript({ peers }))
    try {
      await openGovernance(page)
      await clickPeerMenuAction(page, 'im_alpha', 'peers.unbind')
      const dialog = page.getByRole('dialog', { name: 'peers.unbind.title' })
      await dialog.waitFor()
      await expectText(dialog, 'peers.unbind.hostedMemberRooms')
      await expectText(dialog, 'peers.unbind.hostedOwnerRooms')
      await expectText(dialog, 'peers.unbind.remoteHostedRooms')
      await expectText(dialog, 'peers.unbind.remoteOwnedRooms')
    } finally {
      await browser.close()
    }
  },
  30_000,
)

it.skipIf(!ready)(
  'sends camelCase roomAction from RoomInfoPanel, isolates leave fallback per room, and supports direct local removal',
  async () => {
    const rooms = [
      remoteRoomFixture('room-disabled', 'im_gamma', 'Disabled Host Room'),
      remoteRoomFixture('room-stalled', 'im_alpha', 'Stalled Leave Room'),
      remoteRoomFixture('room-healthy', 'im_alpha', 'Other Room'),
    ]
    const { browser, page } = await openPanel(
      fixtureScript({ rooms, roomActionResult: { status: 'pending' } }),
    )
    try {
      // 1. Disabled host: RoomInfoPanel offers direct local removal and sends
      // camelCase `{ roomId, hostNodeId }` with `force_local: true`.
      await page.getByRole('button', { name: /Disabled Host Room/ }).click()
      await page.getByRole('button', { name: 'rooms.chat.details' }).click()
      const infoPane = page.getByRole('complementary', { name: 'rooms.info.title' })
      await infoPane.waitFor()
      await infoPane.getByRole('button', { name: 'rooms.leave.removeLocal' }).click()
      const removeDialog = page.getByRole('dialog')
      await removeDialog.waitFor()
      await removeDialog.getByRole('button', { name: 'rooms.confirm' }).click()
      await removeDialog.waitFor({ state: 'hidden' })
      await poll(async () => (await payloadsOf(page, 'roomAction')).length).toBe(1)
      expect(await payloadsOf(page, 'roomAction')).toContainEqual({
        roomId: 'room-disabled',
        hostNodeId: 'im_gamma',
        action: 'room.leave',
        params: { force_local: true },
      })

      // 2. Online host whose leave returns `pending`: RoomInfoPanel reveals the
      // local-removal escape hatch after the regular leave does not settle.
      await page.getByRole('button', { name: /Stalled Leave Room/ }).click()
      await infoPane.getByRole('button', { name: 'rooms.settings.leave' }).click()
      const leaveDialog = page.getByRole('dialog')
      await leaveDialog.waitFor()
      await leaveDialog.getByRole('button', { name: 'rooms.confirm' }).click()
      await leaveDialog.waitFor({ state: 'hidden' })
      const fallback = infoPane.getByRole('button', { name: 'rooms.leave.forceLocal' })
      await fallback.waitFor()

      // 3. Switching rooms remounts RoomInfoPanel so the failed leave state
      // from `room-stalled` does not bleed into `room-healthy`.
      await page.getByRole('button', { name: /Other Room/ }).click()
      await poll(() =>
        infoPane.getByRole('button', { name: 'rooms.leave.forceLocal' }).count(),
      ).toBe(0)

      // Returning and triggering the escape hatch removes `room-stalled`.
      await page.getByRole('button', { name: /Stalled Leave Room/ }).click()
      await infoPane.getByRole('button', { name: 'rooms.settings.leave' }).click()
      await leaveDialog.waitFor()
      await leaveDialog.getByRole('button', { name: 'rooms.confirm' }).click()
      await leaveDialog.waitFor({ state: 'hidden' })
      await fallback.waitFor()
      await fallback.click()
      const forceDialog = page.getByRole('dialog')
      await forceDialog.waitFor()
      await forceDialog.getByRole('button', { name: 'rooms.confirm' }).click()
      await forceDialog.waitFor({ state: 'hidden' })
      await poll(async () =>
        (await payloadsOf(page, 'roomAction')).some(
          (payload) =>
            (payload as { roomId?: string; params?: { force_local?: boolean } })?.roomId ===
              'room-stalled' &&
            (payload as { params?: { force_local?: boolean } })?.params?.force_local === true,
        ),
      ).toBe(true)
    } finally {
      await browser.close()
    }
  },
  30_000,
)
