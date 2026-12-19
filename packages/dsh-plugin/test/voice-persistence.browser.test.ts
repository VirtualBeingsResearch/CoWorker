import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { expect, it } from 'vitest'
import { extensionLocale } from '../src/client/extensionLocale.js'

it.each([
  [0, 'Call participants', '1/6 in call', 'Microphone on', 'Back to voice room'],
  [1, '通话成员', '通话中 1/6 人', '麦克风已开启', '返回语音房'],
] as const)(
  'localizes joined voice controls and the roster in locale %s',
  (locale, roster, count, mic, closeText) => {
    const messages = extensionLocale(locale)
    expect(messages['voice.roster']).toBe(roster)
    expect(
      messages['voice.participantCount']?.replace('{count}', '1').replace('{limit}', '6'),
    ).toBe(count)
    expect(messages['voice.microphoneLive']).toBe(mic)
    expect(messages['voice.closeText']).toBe(closeText)
  },
)

const repo = fileURLToPath(new URL('../../..', import.meta.url))
const requireUi = createRequire(new URL('../../ui/package.json', import.meta.url))
const requireCore = createRequire(new URL('../../core/package.json', import.meta.url))
const { chromium } = requireCore('playwright')

/** Playwright's page timeout is 6.5s; keep poll assertions aligned with it under load. */
const waiting = <T>(actual: () => T | Promise<T>) => expect.poll(actual, { timeout: 15_000 })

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
// Every panel the plugin asked the host to show, in order.
const selected = []
let audio
let failNextJoin = false
let failNextCapture = false
Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async () => {
  if (failNextCapture) {
    failNextCapture = false
    throw new DOMException('Capture denied', 'NotAllowedError')
  }
  audio ??= new AudioContext()
  const stream = audio.createMediaStreamDestination().stream
  tracks.push(...stream.getTracks())
  return stream
}})
window.voiceFixture = {
  events,
  states: () => tracks.map((track) => track.readyState),
  selected: () => selected,
  failJoin: () => { failNextJoin = true },
  failCapture: () => { failNextCapture = true },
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
    case 'sendVoiceSignal': return ok(undefined)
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
      const rows = input ? [{ room_id: payload.roomId,
        host_node_id: nodeId, node_id: nodeId, actor_id: actorId, session_id: input.sessionId,
        timestamp: new Date().toISOString(), joined: input.joined, muted: input.muted,
        cam_on: input.camOn, screen_sharing: input.screenSharing }] : []
      if (payload.roomId === voice.room_id) {
        rows.push({ room_id: payload.roomId, host_node_id: nodeId, node_id: 'peer-node',
          actor_id: 'guest', session_id: 'peer-session', timestamp: new Date().toISOString(),
          joined: true, muted: true, cam_on: false, screen_sharing: false })
      }
      return ok({ cursor: 0, signals: [], presence: rows })
    }
    default: return { ok: false, error: { code: 'unavailable' } }
  }
}

window.__ModuleLoader__ = { load({ factory }) {
  const runtime = { react: React, 'react/jsx-runtime': Jsx, 'react-dom': ReactDOM }
  const { apply } = factory((name) => runtime[name])
  const slots = new Map()
  const disposers = []
  apply({ connection: { rpc: { call: rpc } }, layout: { selectPanel: (id) => selected.push(id) },
    locale: { register: () => () => {}, bind: () => (key) => key, getLocale: () => ({ active: 'en' }) },
    // What the plugin asks the host to undo later is kept, as the host keeps it until the plugin is gone.
    effect: (install) => { const dispose = install(); if (typeof dispose === 'function') disposers.push(dispose) },
    slots: { inject: (_, register) => register(), register({ name }, component) {
      slots.set(name, component)
      return () => slots.delete(name)
    } },
  })
  let root = createRoot(document.getElementById('main'))
  root.render(React.createElement(slots.get('main'), { t: (key) => key }))
  // Another panel is chosen, and this one again: the main panel is taken down, and put up again.
  document.addEventListener('unmount-main', () => { root.unmount() })
  document.addEventListener('mount-main', () => {
    root = createRoot(document.getElementById('main'))
    root.render(React.createElement(slots.get('main'), { t: (key) => key }))
  })
  // The plugin is disabled, or loaded again: everything it asked of the host is undone.
  document.addEventListener('dispose-plugin', () => { for (const dispose of disposers.splice(0)) dispose() })
} }
`

type FixtureState = Window & {
  voiceFixture: {
    events: Array<{ roomId: string; joined: boolean; sessionId: string; muted: boolean }>
    states: () => MediaStreamTrackState[]
    selected: () => string[]
    failJoin: () => void
    failCapture: () => void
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
      page.setDefaultTimeout(6500)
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
      const bar = page.locator(
        '.styles_cwim-voice-call-bar[role="group"][aria-label="conversations.activeCall"]',
      )
      const mute = page.locator(
        '.styles_cwim-voice-call-bar button[aria-label="voice.deviceMicrophone"]',
      )
      const leave = bar.getByRole('button', { name: 'voice.leave', exact: true })
      const readTracks = () =>
        page.evaluate(() => (window as unknown as FixtureState).voiceFixture.states())
      const readEvents = () =>
        page.evaluate(() => (window as unknown as FixtureState).voiceFixture.events)
      const selectRoom = (name: string) =>
        page.locator('.conversationLayout_cwi-row-button').filter({ hasText: name }).click()

      // The conversations are the collaboration space's own panel, with no row on the sidebar while they are open:
      // the way back to the space is a row at the foot of the list.
      await page.locator('[data-cwim-open-space]').click()
      expect(
        await page.evaluate(() => (window as unknown as FixtureState).voiceFixture.selected()),
      ).toEqual(['coworker-platform'])

      await selectRoom('Studio')
      const prejoin = page.locator('.styles_cwim-voice-prejoin-media')
      await prejoin.waitFor({ state: 'visible' })
      expect(await prejoin.getByRole('listitem').count()).toBe(3)
      const textSlot = page.locator('[data-cw-voice-text-slot]')
      await waiting(() => textSlot.isVisible()).toBe(false)
      await waiting(() =>
        page.getByRole('button', { name: 'rooms.search.title' }).isVisible(),
      ).toBe(false)
      const textToggle = page.getByRole('button', { name: 'voice.openText', exact: true })
      await textToggle.click()
      await waiting(() => textSlot.isVisible()).toBe(true)
      const textDraft = textSlot.locator('[data-cw-inline-editor]').first()
      // The draft is Lexical contenteditable: use the click + keyboard input
      // path it expects instead of Playwright's direct fill manipulation.
      await textDraft.click()
      await page.keyboard.type('Keep this draft while I check the voice room')
      await waiting(() => textDraft.textContent()).toBe(
        'Keep this draft while I check the voice room',
      )
      await page.getByRole('button', { name: 'voice.closeText', exact: true }).click()
      await waiting(() => textSlot.isVisible()).toBe(false)
      await textToggle.click()
      await waiting(() => textDraft.textContent()).toBe(
        'Keep this draft while I check the voice room',
      )
      await page.getByRole('button', { name: 'voice.closeText', exact: true }).click()
      const joinStudio = page.getByRole('button', { name: 'voice.join', exact: true })
      await joinStudio.waitFor({ state: 'visible' })
      expect(await bar.count()).toBe(0)
      expect(await readEvents()).toEqual([])
      expect(await readTracks()).toEqual([])
      await joinStudio.click()
      await bar.waitFor({ state: 'visible' })
      await mute.waitFor({ state: 'visible' })
      await waiting(() => mute.isEnabled()).toBe(true)
      const roomRoster = page.locator('.styles_cwim-voice-participants')
      const sidebarRoster = page.locator('.styles_cwim-voice-row-roster')
      await roomRoster.getByText('guest@peer-node').waitFor({ state: 'visible' })
      expect(await roomRoster.getByText('voice.you', { exact: true }).isVisible()).toBe(true)
      expect(await readTracks()).toEqual([])
      expect((await readEvents())[0]).toMatchObject({ joined: true, muted: true })
      expect(await mute.getAttribute('aria-pressed')).toBe('false')
      await mute.click()
      await waiting(readTracks).toEqual(['live'])
      await waiting(() => mute.getAttribute('aria-pressed')).toBe('true')
      const studioSession = (await readEvents())[0]!.sessionId

      const back = page.getByRole('button', { name: 'conversations.back' })
      await back.click()
      await page.locator('.conversationLayout_cwi-main').waitFor({ state: 'hidden' })
      // The sidebar roster shows avatar chips (visible) and per-member state text
      // for assistive technology in a visually hidden list.
      await sidebarRoster
        .locator('.styles_cwim-voice-row-chip')
        .first()
        .waitFor({ state: 'visible' })
      expect(await sidebarRoster.locator('.styles_cwim-voice-row-chip').count()).toBe(2)
      expect(
        await sidebarRoster.locator('.styles_cwim-voice-row-chip[title="guest@peer-node"]').count(),
      ).toBe(1)
      const localRosterEntry = sidebarRoster.getByRole('listitem').filter({ hasText: 'voice.you' })
      await waiting(() => localRosterEntry.getByText('voice.microphoneLive').count()).toBe(1)
      await mute.waitFor({ state: 'visible' })
      await leave.waitFor({ state: 'visible' })
      await mute.click()
      await waiting(readTracks).toEqual(['ended'])
      await waiting(() => mute.getAttribute('aria-pressed')).toBe('false')
      await waiting(() => localRosterEntry.getByText('voice.muted').count()).toBe(1)

      await selectRoom('Lounge')
      await page.getByRole('heading', { name: 'Lounge' }).waitFor()
      await waiting(() =>
        page.getByRole('button', { name: 'voice.join', exact: true }).isDisabled(),
      ).toBe(true)
      expect(await bar.isVisible()).toBe(true)
      await page.evaluate(() => (window as unknown as FixtureState).voiceFixture.failCapture())
      await mute.click()
      await bar.getByRole('alert').getByText('voice.errorMedia', { exact: true }).waitFor()
      expect(await mute.getAttribute('aria-pressed')).toBe('false')
      expect(await readTracks()).toEqual(['ended'])
      await mute.focus()
      await page.keyboard.press('Space')
      await waiting(readTracks).toEqual(['ended', 'live'])
      await waiting(() => mute.getAttribute('aria-pressed')).toBe('true')
      expect(
        (await readEvents()).every(
          (entry: { sessionId: string }) => entry.sessionId === studioSession,
        ),
      ).toBe(true)

      await leave.click()
      await bar.waitFor({ state: 'detached' })
      await sidebarRoster.waitFor({ state: 'detached' })
      await waiting(readTracks).toEqual(['ended', 'ended'])
      await waiting(async () => (await readEvents()).at(-1)).toMatchObject({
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
      await waiting(async () => (await readEvents()).at(-1)).toMatchObject({
        roomId: 'lounge',
        joined: false,
        muted: true,
      })
      await selectRoom('Studio')
      const join = page.getByRole('button', { name: 'voice.join', exact: true })
      await page.evaluate(() => (window as unknown as FixtureState).voiceFixture.failJoin())
      await join.click()
      await page
        .locator('.styles_cwim-voice')
        .getByRole('alert')
        .getByText('voice.errorSignaling', { exact: true })
        .waitFor()
      await page.getByRole('status').getByText('voice.errorSignaling', { exact: true }).waitFor()
      await bar.waitFor({ state: 'detached' })
      await waiting(async () => (await readEvents()).at(-1)).toMatchObject({ joined: false })
      const failedSession = (await readEvents()).at(-1)!.sessionId
      await join.click()
      await waiting(() => mute.getAttribute('aria-disabled')).toBeNull()
      await mute.click()
      await waiting(readTracks).toEqual(['ended', 'ended', 'live'])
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
      await waiting(readTracks).toEqual(['ended', 'ended', 'ended'])
      await setSpeakPermission(true)
      await mute.waitFor({ state: 'visible' })
      expect(await mute.getAttribute('aria-pressed')).toBe('false')
      await mute.click()
      await waiting(readTracks).toEqual(['ended', 'ended', 'ended', 'live'])
      await page.evaluate(() => window.dispatchEvent(new Event('pagehide')))
      await bar.waitFor({ state: 'detached' })
      await waiting(readTracks).toEqual(['ended', 'ended', 'ended', 'ended'])
      await waiting(async () => (await readEvents()).at(-1)).toMatchObject({
        roomId: 'voice',
        sessionId: retriedSession,
        joined: false,
      })

      await selectRoom('Studio')
      await join.click()
      await waiting(() => mute.getAttribute('aria-disabled')).toBeNull()
      await mute.click()
      await waiting(readTracks).toEqual(['ended', 'ended', 'ended', 'ended', 'live'])
      const keptSession = (await readEvents()).at(-1)!.sessionId
      const told = (await readEvents()).length
      // Another panel is chosen — the space's — and this one is taken down. The call is the plugin's, not the panel's:
      // it goes on while no panel shows it…
      await page.evaluate(() => document.dispatchEvent(new Event('unmount-main')))
      await page.locator('[data-cw-slot="main"]').waitFor({ state: 'detached' })
      expect(await readTracks()).toEqual(['ended', 'ended', 'ended', 'ended', 'live'])
      expect(
        (await readEvents()).slice(told).some((entry: { joined: boolean }) => !entry.joined),
      ).toBe(false)
      // …and is shown again, the same call with the microphone still live, when the panel is put up again.
      await page.evaluate(() => document.dispatchEvent(new Event('mount-main')))
      await bar.waitFor({ state: 'visible' })
      await mute.waitFor({ state: 'visible' })
      await waiting(() => mute.getAttribute('aria-pressed')).toBe('true')
      expect(await readTracks()).toEqual(['ended', 'ended', 'ended', 'ended', 'live'])
      expect(
        (await readEvents())
          .slice(told)
          .every((entry: { sessionId: string }) => entry.sessionId === keptSession),
      ).toBe(true)
      expect(
        (await readEvents()).slice(told).some((entry: { joined: boolean }) => !entry.joined),
      ).toBe(false)
      await sidebarRoster
        .locator('.styles_cwim-voice-row-chip[title="guest@peer-node"]')
        .waitFor({ state: 'visible' })
      // The plugin being disposed of ends it.
      await page.evaluate(() => document.dispatchEvent(new Event('dispose-plugin')))
      await bar.waitFor({ state: 'detached' })
      await waiting(readTracks).toEqual(['ended', 'ended', 'ended', 'ended', 'ended'])
      await waiting(async () => (await readEvents()).at(-1)).toMatchObject({
        roomId: 'voice',
        sessionId: keptSession,
        joined: false,
        muted: true,
      })
      expect(pageErrors).toEqual([])
    } finally {
      await browser.close()
    }
  },
  30_000,
)
