import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { expect, it } from 'vitest'
import { chromiumReady, webReactReady } from './browser-gate.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '../../..')
const web = path.join(repo, 'apps/web')
const requirePlugin = createRequire(path.join(repo, 'packages/dsh-plugin/package.json'))
const { chromium } = requirePlugin('playwright')
const ready = chromiumReady(chromium) && webReactReady(repo)

// A minimal DSH client context mounts each registered slot into its own React root.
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

const fixture = `
  const HOUR = 3_600_000
  const now = Date.now()
  const ticket = (inviteId, room) => ({
    invite_id: inviteId,
    room_id: room.id,
    room_name: room.name,
    room_kind: room.kind,
    host: { node_id: room.host, public_key: '9F2A7C4ED18B36C5AA19BB02CC13DD24EE35FF46' },
    inviter_node_id: room.host,
    inviter_actor: room.inviter,
    mode: 'opt_in',
    history_mode: 'all',
    issued_at: new Date(now - HOUR).toISOString(),
    expires_at: new Date(now + 72 * HOUR).toISOString(),
    host_signature: 'signature',
  })
  const room = (id, name, kind, host, inviter) => ({ id, name, kind, host, inviter })
  const lounge = room('lounge', 'general-lounge', 'group', 'im_nick', 'Nick')
  const specs = room('specs', 'UI Specs', 'channel', 'im_sarah', 'Sarah')
  const roomView = (target, extra = {}) => ({
    host_node_id: target.host, room_id: target.id, kind: target.kind, name: target.name,
    actor: 'human', role: 'owner', member_count: 8, history_visible_from_seq: 1,
    self_tag_ids: [], visible_rooms: [], messages: [], members: [], tags: [], reachable: true,
    sync_after_seq: 0, sync_after_event_seq: 0, members_visible: true, allow_member_dm: true,
    ...extra,
  })
  window.fixtureCalls = []
  window.fixtureRpc = { call: async (_channel, _endpoint, { method, payload }) => {
    const ok = (value) => ({ ok: true, value })
    switch (method) {
      case 'identity': return ok({ nodeId: 'im_self', actorId: 'human', endpoint: 'http://local.invalid', pairingCode: 'fixture' })
      case 'listPeers': return ok([{ nodeId: 'im_sarah', name: 'Sarah', endpoint: 'http://remote.invalid', actors: ['sarah'] }])
      case 'listChatPreviews': return ok({ latest: [], inbound: [] })
      case 'listRoomDmPreviews': return ok({ latest: [], inbound: [] })
      case 'listRooms': return ok([roomView(lounge)])
      case 'listRoomInvites': return ok([{
        ticket: ticket('inv-specs', specs), actor: 'human', inviter_note: 'Review notes inside',
        status: 'pending', autoJoined: false,
      }])
      case 'listRoomInbox': return ok([{
        id: 'joined-row', type: 'room.invite.result', room_id: lounge.id, host_node_id: lounge.host,
        timestamp: new Date(now - 3 * 24 * HOUR).toISOString(), read: false,
        details: { status: 'joined', ticket: ticket('inv-lounge', lounge) },
      }, {
        id: 'access-row', type: 'space.access_changed', room_id: 'space-1', host_node_id: 'im_sarah',
        timestamp: new Date(now - 6 * HOUR).toISOString(), read: true,
        details: {
          room_name: 'Test Space', added_tags: [], removed_tags: [], added_tags_total: 0,
          removed_tags_total: 0, added_rooms: 1, removed_rooms: 0, room_state_version: 1,
        },
      }])
      case 'respondRoomInvite':
      case 'readRoomInbox':
      case 'removeRoomInbox':
        window.fixtureCalls.push({ method, payload })
        return ok(method === 'respondRoomInvite' ? { status: 'joined' } : { status: 'accepted', removed: 1 })
      default: return ok([])
    }
  } }
`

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
      outfile: path.join(here, 'system-inbox.js'),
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

it.skipIf(!ready)(
  'opens the system inbox, inspects one signed ticket, and acts on an invitation',
  async () => {
    const { host, artifact } = await compileSlots()
    const browser = await chromium.launch({ executablePath: chromium.executablePath() })
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      await page.setContent('<div id="main" style="height: 880px"></div>')
      await page.addScriptTag({ content: fixture })
      await page.addScriptTag({ content: host })
      await page.addScriptTag({ content: artifact })
      const shell = page.getByRole('region', { name: 'title' })
      await shell.waitFor()
      await shell.locator('button[data-kind="inbox"]').click()
      const removalIds = () =>
        page.evaluate(() =>
          (
            window as unknown as {
              fixtureCalls: { method: string; payload?: { ids?: string[] } }[]
            }
          ).fixtureCalls
            .filter((call) => call.method === 'removeRoomInbox')
            .map((call) => call.payload?.ids),
        )

      const inbox = shell.getByRole('region', { name: 'rooms.inbox.title' })
      await inbox.waitFor()
      // Each filter counts every item once, and its chip agrees with the cards below.
      expect(await inbox.getByRole('button', { name: 'rooms.inbox.filterAll 3' }).count()).toBe(1)
      expect(await inbox.getByRole('button', { name: 'rooms.inbox.filterPending 1' }).count()).toBe(
        1,
      )
      expect(await inbox.getByRole('button', { name: 'rooms.inbox.filterNotice 1' }).count()).toBe(
        1,
      )
      expect(await inbox.getByRole('button', { name: 'rooms.inbox.filterHistory 1' }).count()).toBe(
        1,
      )

      // The pending invitation carries its note and its target room.
      const invite = inbox.locator('article').first()
      await invite.getByText('Review notes inside').waitFor()
      await invite.getByText('UI Specs').first().waitFor()

      // Viewing the ticket opens the audit panel beside the list.
      await invite.getByRole('button', { name: 'rooms.inbox.viewTicket' }).click()
      const audit = shell.getByRole('region', { name: 'rooms.inbox.auditTitle' })
      await audit.waitFor()
      await audit.getByText('inv-specs', { exact: true }).waitFor()
      await audit.getByText('rooms.inbox.auditValid').waitFor()

      // Accepting the invitation asks the host and acknowledges the notice it came with.
      await invite.getByRole('button', { name: 'rooms.inbox.acceptInvite' }).click()
      await expect
        .poll(() =>
          page.evaluate(() =>
            (window as unknown as { fixtureCalls: { method: string }[] }).fixtureCalls.map(
              (call) => call.method,
            ),
          ),
        )
        .toContain('respondRoomInvite')

      // A notice is a system message too, so it can be deleted from its own filter.
      await inbox.getByRole('button', { name: 'rooms.inbox.filterNotice 1' }).click()
      const notice = inbox.locator('article').first()
      await notice.getByText('Test Space').waitFor()
      await notice.getByRole('button', { name: 'rooms.delete' }).click()
      await expect.poll(removalIds).toContainEqual(['access-row'])

      // The handled record can be removed from the history filter.
      await inbox.getByRole('button', { name: 'rooms.inbox.filterHistory 1' }).click()
      await inbox.getByRole('button', { name: 'rooms.inbox.removeRecord' }).click()
      await expect.poll(removalIds).toContainEqual(['joined-row'])

      // One confirmation clears every deletable message of the visible scope.
      await inbox.getByRole('button', { name: 'rooms.inbox.filterAll 3' }).click()
      await inbox.getByRole('button', { name: 'rooms.inbox.clearAll' }).click()
      const confirm = inbox.getByRole('group', { name: 'rooms.inbox.clearAllConfirm' })
      await confirm.getByRole('button', { name: 'rooms.confirm' }).click()
      await expect.poll(removalIds).toContainEqual(['access-row', 'joined-row'])
      expect(await removalIds()).toEqual([
        ['access-row'],
        ['joined-row'],
        ['access-row', 'joined-row'],
      ])
    } finally {
      await browser.close()
    }
  },
  25_000,
)

it.skipIf(!ready)(
  'renders incoming friend requests in the system inbox with fingerprint, warning, and approval',
  async () => {
    const { host, artifact } = await compileSlots()
    const browser = await chromium.launch({ executablePath: chromium.executablePath() })
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      await page.setContent('<div id="main" style="height: 880px"></div>')
      const pairFixture = `
        const now = Date.now()
        window.fixtureCalls = []
        window.fixtureRpc = { call: async (_channel, _endpoint, { method, payload }) => {
          const ok = (value) => ({ ok: true, value })
          switch (method) {
            case 'identity': return ok({ nodeId: 'im_self12345678', actorId: 'default', endpoint: 'https://bob.example/a2a', pairingCode: 'im-id:v1:fixture' })
            case 'listPeers': return ok([{ nodeId: 'im_sarah1234567', name: 'Sarah', endpoint: 'https://sarah.example/a2a', actors: ['default'] }])
            case 'listChatPreviews': return ok({ latest: [], inbound: [] })
            case 'listRoomDmPreviews': return ok({ latest: [], inbound: [] })
            case 'listRooms': return ok([])
            case 'listRoomInvites': return ok([])
            case 'listRoomInbox': return ok([])
            case 'pairRequests.list': return ok([{
              requestId: 'req-alice-1',
              tokenId: 'pair_aaaaaaaaaaaaaaaa',
              inviteLabel: 'For Alice',
              requesterNodeId: 'im_alice1234567',
              requesterName: 'Alice',
              requesterPublicKey: '9F2A7C4ED18B36C5AA19BB02CC13DD24EE35FF46',
              requesterEndpoint: 'http://127.0.0.1:45678/a2a',
              requesterActors: ['default'],
              requesterCapabilities: { participant: true, relay: false, host: false },
              note: 'Hi Bob, it is Alice',
              loopbackWarning: true,
              createdAt: new Date(now - 60_000).toISOString(),
              expiresAt: new Date(now + 14 * 60_000).toISOString(),
              status: 'pending',
            }])
            case 'pairRequests.respond':
              window.fixtureCalls.push({ method, payload })
              return ok({ request: { requestId: payload.requestId, status: 'accepted' } })
            default: return ok([])
          }
        } }
      `
      await page.addScriptTag({ content: pairFixture })
      await page.addScriptTag({ content: host })
      await page.addScriptTag({ content: artifact })
      const shell = page.getByRole('region', { name: 'title' })
      await shell.waitFor()
      await shell.locator('button[data-kind="inbox"]').click()

      const inbox = shell.getByRole('region', { name: 'rooms.inbox.title' })
      await inbox.waitFor()
      const card = inbox.locator('article[data-kind="pair_request"]').first()
      await card.waitFor()
      await card.getByText('Alice', { exact: true }).waitFor()
      await card.getByText('Hi Bob, it is Alice').waitFor()
      await card.getByText('rooms.inbox.pairLoopbackWarning').waitFor()

      await card.getByRole('button', { name: 'rooms.inbox.pairAccept' }).click()
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (
                window as unknown as {
                  fixtureCalls: {
                    method: string
                    payload?: { requestId?: string; decision?: string }
                  }[]
                }
              ).fixtureCalls,
          ),
        )
        .toContainEqual({
          method: 'pairRequests.respond',
          payload: { requestId: 'req-alice-1', decision: 'accept' },
        })
    } finally {
      await browser.close()
    }
  },
  25_000,
)
