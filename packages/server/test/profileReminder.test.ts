import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { tr } from '@coworker/i18n'
import { createHarness, mountApp, type Harness } from './helpers/runtimeHarness.js'

const DAY_MS = 24 * 60 * 60 * 1000
const readmePath = (harness: Harness) => path.join(harness.identity.dir, 'profile.md')
const expectedReminder = (harness: Harness) =>
  tr('notification.profile_reminder', {
    path: readmePath(harness).split(path.sep).join('/'),
    max_chars: 200,
    days: 14,
  })
const systemNotices = (harness: Harness) =>
  harness.runtime.inboxWatcher
    .getPending()
    .filter((event) => event.source === 'system')
    .map((event) => event.content)

function writeReadme(harness: Harness, content: string, ageMs = 0): void {
  mkdirSync(harness.identity.dir, { recursive: true })
  writeFileSync(readmePath(harness), content, 'utf8')
  if (ageMs > 0) {
    const stamp = new Date(Date.now() - ageMs)
    utimesSync(readmePath(harness), stamp, stamp)
  }
}

describe('GET /profile readme reminder', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    vi.useRealTimers()
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  async function boot(harnessOptions: Parameters<typeof createHarness>[0] = {}) {
    const harness = await createHarness(harnessOptions)
    cleanups.push(() => harness.close())
    const app = mountApp(harness)
    const getProfile = async () =>
      (await (await app.request('/profile')).json()) as { readme: string | null }
    return { harness, app, getProfile }
  }

  it('never reminds before the first cycle or during first-run setup', async () => {
    const { harness, getProfile } = await boot()
    // No readme at all, but the agent has not run yet: nothing to act on a reminder.
    expect(await getProfile()).toEqual(expect.objectContaining({ readme: null }))
    expect(systemNotices(harness)).toEqual([])
    expect(existsSync(readmePath(harness))).toBe(false)

    harness.runtime.state.cycle_count = 1
    expect(await getProfile()).toEqual(expect.objectContaining({ readme: null }))
    expect(systemNotices(harness)).toEqual([expectedReminder(harness)])

    // At most once per interval: repeated page loads stay silent.
    await getProfile()
    await getProfile()
    expect(systemNotices(harness)).toEqual([])

    // During first-run setup the page itself is redirected to the console, so the
    // reminder can never fire for an instance that has no model to act on it.
    const setup = await boot({ setupMode: true })
    setup.harness.runtime.state.cycle_count = 1
    const redirected = await setup.app.request('/profile')
    expect(redirected.status).toBe(303)
    expect(systemNotices(setup.harness)).toEqual([])
  })

  it('reminds while the readme is empty or older than 14 days, and stays quiet while it is fresh', async () => {
    const blank = await boot()
    blank.harness.runtime.state.cycle_count = 1
    writeReadme(blank.harness, '   \n')
    expect(await blank.getProfile()).toEqual(expect.objectContaining({ readme: null }))
    expect(systemNotices(blank.harness)).toEqual([expectedReminder(blank.harness)])

    const stale = await boot()
    stale.harness.runtime.state.cycle_count = 1
    writeReadme(stale.harness, 'I am Lumen.', 15 * DAY_MS)
    expect(await stale.getProfile()).toEqual(expect.objectContaining({ readme: 'I am Lumen.' }))
    expect(systemNotices(stale.harness)).toEqual([expectedReminder(stale.harness)])

    const fresh = await boot()
    fresh.harness.runtime.state.cycle_count = 1
    writeReadme(fresh.harness, 'I am Lumen.', 13 * DAY_MS)
    expect(await fresh.getProfile()).toEqual(expect.objectContaining({ readme: 'I am Lumen.' }))
    expect(systemNotices(fresh.harness)).toEqual([])
  })

  it('reminds again once 14 days have passed since the previous reminder', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = new Date('2026-11-28T09:00:00.000Z')
    vi.setSystemTime(start)
    const { harness, getProfile } = await boot()
    harness.runtime.state.cycle_count = 1

    await getProfile()
    expect(systemNotices(harness)).toEqual([expectedReminder(harness)])

    vi.setSystemTime(start.getTime() + 13 * DAY_MS)
    await getProfile()
    expect(systemNotices(harness)).toEqual([])

    vi.setSystemTime(start.getTime() + 14 * DAY_MS)
    await getProfile()
    expect(systemNotices(harness)).toEqual([expectedReminder(harness)])
  })
})
