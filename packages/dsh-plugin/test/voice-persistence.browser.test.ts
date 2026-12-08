import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

const repo = fileURLToPath(new URL('../../..', import.meta.url))
const requireUi = createRequire(new URL('../../ui/package.json', import.meta.url))
const requireCore = createRequire(new URL('../../core/package.json', import.meta.url))
const { chromium } = requireCore('playwright')

// Use the actual compiled Client slot with a local RPC double and synthetic audio tracks.
const host = `
import * as React from 'react'
import * as Jsx from 'react/jsx-runtime'
import * as ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'

const nodeId = 'local-node'
const actorId = 'human'
const memberId = actorId + '@' + nodeId
const member = { member_id: memberId, actor: actorId, node_id: nodeId, role: 'owner',
  tag_ids: [], history_visible_from_seq: 1, last_read_seq: 0 }
const voice = { room_id: 'voice', host_node_id: nodeId, name: 'Studio', kind: 'voice',
  owner_member_id: memberId, announcement_version: 0, extensions: {}, tags: [], members: [member],
  latest_seq: 0, latest_event_seq: 0, room_state_version: 1, updated_at: Date.now(),
  actor: actorId, role: 'owner', member_count: 1, history_visible_from_seq: 1, self_tag_ids: [],
  visible_rooms: [], messages: [], reachable: true, sync_after_seq: 0, sync_after_event_seq: 0,
  members_visible: true, allow_member_dm: false, read_receipts_enabled: false, post_policy: 'all',
  invite_policy: 'all_members', allow_comments: false, allow_multi_hop: false, slow_mode_seconds: 0,
  voice_speak_policy: 'all', max_attachment_bytes: 0 }
const lounge = { ...voice, room_id: 'lounge', name: 'Lounge', role: 'member',
  voice_speak_policy: 'admins_only' }
const presence = new Map()
const events = []
const tracks = []
let audio
let failNextJoin = false
Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async () => {
  audio ??= new AudioContext()
  const stream = audio.createMediaStreamDestination().stream
  tracks.push(...stream.getTracks())
  return stream
}})
window.voiceFixture = {
  events,
  states: () => tracks.map((track) => track.readyState),
  failJoin: () => { failNextJoin = true },
  setSpeakPermission: (allowed) => {
    voice.role = allowed ? 'owner' : 'member'
    voice.voice_speak_policy = allowed ? 'all' : 'admins_only'
  },
}

async function rpc(_channel, _endpoint, { method, payload }) {
  const ok = (value) => ({ ok: true, value })
  switch (method) {
    case 'identity': return ok({ nodeId, actorId, endpoint: 'http://local.invalid', pairingCode: 'fixture' })
    case 'listRooms': return ok(structuredClone([voice, lounge]))
    case 'listPeers':
    case 'listRoomInvites':
    case 'listRoomInbox':
    case 'voice.iceServers': return ok([])
    case 'workbench.reviewCount': return ok(0)
    case 'syncRoom': return ok({ status: 'accepted' })
    case 'setVoicePresence': {
      const { input, roomId } = payload
      presence.set(roomId, input)
      events.push({ roomId, joined: input.joined, sessionId: input.sessionId, muted: input.muted })
      return ok(undefined)
    }
    case 'pollRoomVoice': {
      if (failNextJoin) {
        failNextJoin = false
        return { ok: false, error: { code: 'unavailable' } }
      }
      const input = presence.get(payload.roomId)
      return ok({ cursor: 0, signals: [], presence: input ? [{ room_id: payload.roomId,
        host_node_id: nodeId, node_id: nodeId, actor_id: actorId, session_id: input.sessionId,
        timestamp: new Date().toISOString(), joined: input.joined, muted: input.muted,
        cam_on: input.camOn, screen_sharing: input.screenSharing }] : [] })
    }
    default: return { ok: false, error: { code: 'unavailable' } }
  }
}

window.__ModuleLoader__ = { load({ factory }) {
  const runtime = { react: React, 'react/jsx-runtime': Jsx, 'react-dom': ReactDOM }
  const { apply } = factory((name) => runtime[name])
  const slots = new Map()
  apply({ connection: { rpc: { call: rpc } }, layout: {},
    locale: { register: () => () => {}, bind: () => (key) => key, getLocale: () => ({ active: 'en' }) },
    effect: (install) => install(),
    slots: { inject: (_, register) => register(), register({ name }, component) {
      slots.set(name, component)
      return () => slots.delete(name)
    } },
  })
  const root = createRoot(document.getElementById('main'))
  root.render(React.createElement(slots.get('main'), { t: (key) => key }))
  document.addEventListener('unmount-main', () => { root.unmount(); void audio?.close() })
} }
`

type FixtureState = Window & {
  voiceFixture: {
    events: Array<{ roomId: string; joined: boolean; sessionId: string; muted: boolean }>
    states: () => MediaStreamTrackState[]
    failJoin: () => void
    setSpeakPermission: (allowed: boolean) => void
  }
}

it.skipIf(!existsSync(chromium.executablePath()))(
  'keeps call mute and hangup usable when navigating on narrow screens',
  async () => {
    const [fixture, client] = await Promise.all([
      build({
        stdin: { contents: host, resolveDir: repo },
        bundle: true,
        alias: {
          react: requireUi.resolve('react'),
          'react/jsx-runtime': requireUi.resolve('react/jsx-runtime'),
          'react-dom': requireUi.resolve('react-dom'),
          'react-dom/client': requireUi.resolve('react-dom/client'),
        },
        write: false,
      }),
      build({
        entryPoints: [fileURLToPath(new URL('../src/client/index.tsx', import.meta.url))],
        bundle: true,
        jsx: 'automatic',
        format: 'cjs',
        target: 'chrome120',
        external: ['react', 'react/jsx-runtime', 'react-dom'],
        outfile: 'voice-persistence.js',
        write: false,
      }),
    ])
    const css = client.outputFiles.find((file) => file.path.endsWith('.css'))!.text
    const js = client.outputFiles.find((file) => file.path.endsWith('.js'))!.text
    const browser = await chromium.launch({ executablePath: chromium.executablePath() })
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 800 } })
      const pageErrors: string[] = []
      page.on('pageerror', (error: Error) => pageErrors.push(error.message))
      page.setDefaultTimeout(3500)
      await page.route(
        'http://localhost/call-fixture',
        (route: { fulfill(response: { contentType: string; body: string }): Promise<void> }) =>
          route.fulfill({
            contentType: 'text/html',
            body: '<div id="main" style="height: 780px"></div>',
          }),
      )
      await page.goto('http://localhost/call-fixture')
      await page.addScriptTag({ content: fixture.outputFiles[0]!.text })
      await page.addScriptTag({
        content: `window.__ModuleLoader__.load({ factory(require) {
          const module = { exports: {} }
          const exports = module.exports
          const __COWORKER_UI_CSS__ = ${JSON.stringify(css)}
          ${js}
          return module.exports
        } })`,
      })
      const bar = page.getByRole('group', { name: 'conversations.activeCall' })
      const mute = bar.getByRole('button', { name: 'voice.deviceMicrophone' })
      const leave = bar.getByRole('button', { name: 'voice.leave' })
      const readTracks = () =>
        page.evaluate(() => (window as unknown as FixtureState).voiceFixture.states())
      const readEvents = () =>
        page.evaluate(() => (window as unknown as FixtureState).voiceFixture.events)
      const selectRoom = (name: string) =>
        page.locator('.cwi-row-button').filter({ hasText: name }).click()

      await selectRoom('Studio')
      await page.getByRole('button', { name: 'voice.join', exact: true }).click()
      await expect.poll(() => mute.getAttribute('aria-disabled')).toBeNull()
      expect(await mute.getAttribute('aria-pressed')).toBe('false')
      await mute.click()
      await expect.poll(readTracks).toEqual(['live'])
      await expect.poll(() => mute.getAttribute('aria-pressed')).toBe('true')
      const studioSession = (await readEvents())[0]!.sessionId

      const back = page.getByRole('button', { name: 'conversations.back' })
      await back.click()
      await page.locator('.cwi-main').waitFor({ state: 'hidden' })
      await mute.waitFor({ state: 'visible' })
      await leave.waitFor({ state: 'visible' })
      await mute.click()
      await expect.poll(readTracks).toEqual(['ended'])
      await expect.poll(() => mute.getAttribute('aria-pressed')).toBe('false')

      await selectRoom('Lounge')
      await page.getByRole('heading', { name: 'Lounge' }).waitFor()
      await expect
        .poll(() => page.getByRole('button', { name: 'voice.join', exact: true }).isDisabled())
        .toBe(true)
      expect(await bar.isVisible()).toBe(true)
      await mute.focus()
      await page.keyboard.press('Space')
      await expect.poll(readTracks).toEqual(['ended', 'live'])
      await expect.poll(() => mute.getAttribute('aria-pressed')).toBe('true')
      expect(
        (await readEvents()).every(
          (entry: { sessionId: string }) => entry.sessionId === studioSession,
        ),
      ).toBe(true)

      await leave.click()
      await bar.waitFor({ state: 'detached' })
      await expect.poll(readTracks).toEqual(['ended', 'ended'])
      await expect
        .poll(async () => (await readEvents()).at(-1))
        .toMatchObject({
          roomId: 'voice',
          sessionId: studioSession,
          joined: false,
          muted: true,
        })

      await page.getByRole('button', { name: 'voice.join', exact: true }).click()
      await bar.waitFor()
      expect(await mute.count()).toBe(0)
      await back.click()
      await leave.click()
      await bar.waitFor({ state: 'detached' })
      await expect
        .poll(async () => (await readEvents()).at(-1))
        .toMatchObject({
          roomId: 'lounge',
          joined: false,
          muted: true,
        })
      await selectRoom('Studio')
      const join = page.getByRole('button', { name: 'voice.join', exact: true })
      await page.evaluate(() => (window as unknown as FixtureState).voiceFixture.failJoin())
      await join.click()
      await page.getByText('voice.errorSignaling', { exact: true }).waitFor()
      await bar.waitFor({ state: 'detached' })
      await expect.poll(async () => (await readEvents()).at(-1)).toMatchObject({ joined: false })
      const failedSession = (await readEvents()).at(-1)!.sessionId
      await join.click()
      await expect.poll(() => mute.getAttribute('aria-disabled')).toBeNull()
      await mute.click()
      await expect.poll(readTracks).toEqual(['ended', 'ended', 'live'])
      const retriedSession = (await readEvents()).at(-1)!.sessionId
      expect(retriedSession).not.toBe(failedSession)

      await back.click()
      const setSpeakPermission = async (allowed: boolean) => {
        await page.evaluate(
          (allowed: boolean) =>
            (window as unknown as FixtureState).voiceFixture.setSpeakPermission(allowed),
          allowed,
        )
        await page.getByRole('button', { name: 'refresh', exact: true }).click()
      }
      await setSpeakPermission(false)
      await mute.waitFor({ state: 'detached' })
      await expect.poll(readTracks).toEqual(['ended', 'ended', 'ended'])
      await setSpeakPermission(true)
      await mute.waitFor({ state: 'visible' })
      expect(await mute.getAttribute('aria-pressed')).toBe('false')
      await mute.click()
      await expect.poll(readTracks).toEqual(['ended', 'ended', 'ended', 'live'])
      await page.evaluate(() => window.dispatchEvent(new Event('pagehide')))
      await bar.waitFor({ state: 'detached' })
      await expect.poll(readTracks).toEqual(['ended', 'ended', 'ended', 'ended'])
      await expect
        .poll(async () => (await readEvents()).at(-1))
        .toMatchObject({
          roomId: 'voice',
          sessionId: retriedSession,
          joined: false,
        })

      await selectRoom('Studio')
      await join.click()
      await expect.poll(() => mute.getAttribute('aria-disabled')).toBeNull()
      await mute.click()
      await expect.poll(readTracks).toEqual(['ended', 'ended', 'ended', 'ended', 'live'])
      await page.evaluate(() => document.dispatchEvent(new Event('unmount-main')))
      await page.locator('[data-cw-slot="main"]').waitFor({ state: 'detached' })
      await expect.poll(readTracks).toEqual(['ended', 'ended', 'ended', 'ended', 'ended'])
      await expect
        .poll(async () => (await readEvents()).at(-1))
        .toMatchObject({
          roomId: 'voice',
          joined: false,
          muted: true,
        })
      expect(pageErrors).toEqual([])
    } finally {
      await browser.close()
    }
  },
  20_000,
)
