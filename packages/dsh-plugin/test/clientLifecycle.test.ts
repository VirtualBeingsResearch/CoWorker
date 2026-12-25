import { expect, it, vi } from 'vitest'
import type { WireResult } from '../src/client/api.js'
import { createSurfaceLifecycle, isHostRouteGone } from '../src/client/lifecycle.js'

const PANEL = 'coworker-im'
const SURFACES = ['main', 'sidebar.panellist']
const CONFIG = 'plugins.bundle.config'
const never = 3_600_000

const ok: WireResult = { ok: true, value: null }
const routeGone: WireResult = {
  ok: false,
  error: { code: 'route_not_found', message: 'Request failed with HTTP 404' },
}
const domainFailure: WireResult = {
  ok: false,
  error: { code: 'unavailable', message: 'unavailable' },
}

interface HarnessOptions {
  results?: (WireResult | Error)[]
  activePanelId?: string | null
  throwingDisposer?: string
  panels?: readonly string[]
}

function harness({
  results = [ok],
  activePanelId = null,
  throwingDisposer,
  panels,
}: HarnessOptions = {}) {
  const entries = new Map<string, string>()
  const panelCalls: (string | null)[] = []
  const resetListeners: (() => void)[] = []
  const teardowns: (() => void)[] = []
  let currentPanelId = activePanelId
  let cursor = 0
  const register = (slot: string) => () => {
    entries.set(slot, `${slot}-component`)
    return () => {
      if (slot === throwingDisposer) throw new Error('disposer failed')
      entries.delete(slot)
    }
  }
  const lifecycle = createSurfaceLifecycle({
    panelId: PANEL,
    panels,
    slots: {
      inject(_name, setup) {
        const remove = setup()
        return () => remove()
      },
    },
    layout: {
      selectPanel(id) {
        panelCalls.push(id)
        currentPanelId = id
      },
      panelInfo: { getSnapshot: () => ({ activePanelId: currentPanelId }) },
    },
    effect(setup) {
      const teardown = setup()
      if (teardown) teardowns.push(teardown)
    },
    on: (_event, listener) => {
      resetListeners.push(listener)
      return () => {
        resetListeners.splice(resetListeners.indexOf(listener), 1)
      }
    },
    call: async () => {
      const next = results[cursor++]
      if (next instanceof Error) throw next
      return next ?? ok
    },
    surfaces: SURFACES.map((slot) => ({ name: slot, register: register(slot) })),
    config: { name: CONFIG, register: register(CONFIG) },
    probeIntervalMs: never,
  })
  const flush = (sent: number) => vi.waitFor(() => expect(cursor).toBeGreaterThanOrEqual(sent))
  return { lifecycle, entries, panelCalls, resetListeners, teardowns, flush, sent: () => cursor }
}

it('registers the main, sidebar and bundle config slots on creation', async () => {
  const state = harness()
  await state.flush(1)
  expect([...state.entries.keys()].sort()).toEqual([CONFIG, ...SURFACES].sort())
})

it('resets whichever of its panels is selected when it is torn down, and nobody else’s', async () => {
  const SECONDARY = 'coworker-secondary'
  for (const activePanelId of [PANEL, SECONDARY]) {
    const state = harness({ activePanelId, panels: [PANEL, SECONDARY] })
    await state.flush(1)
    state.teardowns[0]!()
    expect(state.panelCalls, activePanelId).toEqual([null])
  }
  // A panel that is not the plugin's is left selected.
  const other = harness({ activePanelId: 'somebody-else', panels: [PANEL, SECONDARY] })
  await other.flush(1)
  other.teardowns[0]!()
  expect(other.panelCalls).toEqual([])
  // Named only one panel, it resets only that one.
  const single = harness({ activePanelId: SECONDARY })
  await single.flush(1)
  single.teardowns[0]!()
  expect(single.panelCalls).toEqual([])
})

it('the effect teardown unregisters every slot, resets the panel and stops probing', async () => {
  const state = harness({ activePanelId: PANEL })
  await state.flush(1)
  expect(state.teardowns).toHaveLength(1)
  const sent = state.sent()
  state.teardowns[0]!()
  expect([...state.entries.keys()]).toEqual([])
  expect(state.panelCalls).toEqual([null])
  await state.lifecycle.probe()
  expect(state.sent()).toBe(sent)
})

it('unmounts the surfaces but keeps the config page when the route answers 404', async () => {
  const state = harness({ activePanelId: PANEL, results: [ok, routeGone] })
  await state.flush(1)
  await state.lifecycle.probe()
  expect([...state.entries.keys()]).toEqual([CONFIG])
  expect(state.panelCalls).toEqual([null])
})

it('unmounts the surfaces when DSH rejects the missing route with a transport error', async () => {
  const state = harness({
    activePanelId: PANEL,
    results: [ok, new Error('transport failure for /api/coworker-im: HTTP 404')],
  })
  await state.flush(1)
  await state.lifecycle.probe()
  expect([...state.entries.keys()]).toEqual([CONFIG])
  expect(state.panelCalls).toEqual([null])
})

it('keeps the surfaces mounted while the plugin still answers with a domain error', async () => {
  const state = harness({ results: [ok, domainFailure] })
  await state.flush(1)
  await state.lifecycle.probe()
  expect([...state.entries.keys()].sort()).toEqual([CONFIG, ...SURFACES].sort())
  expect(state.panelCalls).toEqual([])
})

it('keeps the surfaces mounted on a thrown transport failure that is not a missing route', async () => {
  const state = harness({
    activePanelId: PANEL,
    results: [ok, new Error('transport failure for /api/coworker-im: HTTP 502')],
  })
  await state.flush(1)
  await state.lifecycle.probe()
  expect([...state.entries.keys()].sort()).toEqual([CONFIG, ...SURFACES].sort())
  expect(state.panelCalls).toEqual([])
})

it('remounts the surfaces once the plugin answers again after a 404', async () => {
  const state = harness({ results: [ok, routeGone, ok] })
  await state.flush(1)
  await state.lifecycle.probe()
  expect([...state.entries.keys()]).toEqual([CONFIG])
  await state.lifecycle.probe()
  expect([...state.entries.keys()].sort()).toEqual([CONFIG, ...SURFACES].sort())
})

it('remounts the surfaces on connection/reset after a 404', async () => {
  const state = harness({ results: [ok, routeGone, ok] })
  await state.flush(1)
  await state.lifecycle.probe()
  expect([...state.entries.keys()]).toEqual([CONFIG])
  for (const listener of state.resetListeners) listener()
  expect(state.entries.has('main')).toBe(true)
  expect(state.entries.has('sidebar.panellist')).toBe(true)
  await state.flush(3)
})

it('a throwing slot disposer does not block the other disposers', async () => {
  const state = harness({ results: [ok, routeGone], throwingDisposer: 'main' })
  await state.flush(1)
  await expect(state.lifecycle.probe()).resolves.toBeUndefined()
  expect(state.entries.has('sidebar.panellist')).toBe(false)
  expect(state.entries.has(CONFIG)).toBe(true)
})

it('classifies only transport-level 404 failures as a missing plugin route', () => {
  expect(
    isHostRouteGone({ code: 'route_not_found', message: 'Request failed with HTTP 404' }),
  ).toBe(true)
  expect(isHostRouteGone({ code: 'unavailable', message: 'HTTP 404 while answering' })).toBe(false)
  expect(
    isHostRouteGone({ code: 'gateway_timeout', message: 'Request failed with HTTP 502' }),
  ).toBe(false)
  expect(isHostRouteGone({ code: 'route_not_found' })).toBe(false)
  expect(isHostRouteGone(new Error('transport failure for /api/coworker-im: HTTP 404'))).toBe(true)
  expect(isHostRouteGone(new TypeError('Failed to fetch'))).toBe(false)
})
