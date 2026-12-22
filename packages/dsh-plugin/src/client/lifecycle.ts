import { IM_CHANNEL, IM_ENDPOINT } from '../wire.js'
import { errorCodes, type WireResult } from './api.js'

const domainCodes: ReadonlySet<string> = new Set(errorCodes)
const PROBE_METHOD = 'identity'
const PROBE_TIMEOUT_MS = 10_000
const DEFAULT_PROBE_INTERVAL_MS = 10_000

/**
 * Only an unknown code together with a transport-level 404 says the plugin
 * route is gone: failures produced by the plugin handler always carry a
 * domain code, and any other transport failure is treated as transient.
 */
export function isHostRouteGone(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const { code, message } = error as { code?: unknown; message?: unknown }
  return (
    (typeof code !== 'string' || !domainCodes.has(code)) &&
    typeof message === 'string' &&
    /HTTP\s+404/i.test(message)
  )
}

export interface SurfaceSlots {
  inject(name: string, register: () => () => void): () => void
}

export interface SurfaceLayout {
  selectPanel(id: string | null): void
  panelInfo?: { getSnapshot(): { activePanelId: string | null } }
}

export interface SurfaceRegistration {
  name: string
  register: () => () => void
}

export interface SurfaceLifecycleOptions {
  panelId: string
  /** Every main panel of the plugin, when it has more than the one: whichever is selected is reset. */
  panels?: readonly string[]
  slots: SurfaceSlots
  layout?: SurfaceLayout
  effect(setup: () => void | (() => void), label: string): void
  on?(event: string, listener: () => void): () => void
  call(
    channel: string,
    endpoint: string,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<WireResult>
  surfaces: readonly SurfaceRegistration[]
  config?: SurfaceRegistration
  probeIntervalMs?: number
}

/**
 * Owns the visible plugin surfaces so a stale client tab can clean itself up
 * after DSH disable/uninstall. Slot disposers are collected and released
 * explicitly instead of relying on host-side slot reversion, the active panel
 * is reset so the layout never keeps a ghost selection, and a periodic probe
 * unmounts the surfaces once the plugin route stops answering. The bundle
 * config page stays mounted without a route so the tab can reinstall or
 * repair the plugin, matching the shipped DSH plugin convention.
 */
export function createSurfaceLifecycle(options: SurfaceLifecycleOptions): {
  probe(): Promise<void>
  dispose(): void
} {
  const { slots, effect, call } = options
  const layout = options.layout
  const probeIntervalMs = options.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS
  const surfaceDisposers = new Set<() => void>()
  const configDisposers = new Set<() => void>()
  let disposed = false
  let mounted = false
  let probing = false
  let offReset: (() => void) | undefined

  // Whichever of the plugin's panels is selected is reset, so that the layout keeps no ghost selection.
  const panels = new Set(options.panels ?? [options.panelId])
  const resetPanel = (): void => {
    try {
      const active = layout?.panelInfo?.getSnapshot().activePanelId
      if (active && panels.has(active)) layout?.selectPanel(null)
    } catch {
      // The layout may be reloading; never let cleanup fail the plugin.
    }
  }

  const mountSurfaces = (): void => {
    if (disposed || mounted) return
    mounted = true
    for (const surface of options.surfaces)
      surfaceDisposers.add(slots.inject(surface.name, surface.register))
  }

  const unmountSurfaces = (): void => {
    if (!mounted) return
    mounted = false
    for (const dispose of [...surfaceDisposers]) {
      surfaceDisposers.delete(dispose)
      try {
        dispose()
      } catch {
        // A slot owner that already unloaded is harmless.
      }
    }
    resetPanel()
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    unmountSurfaces()
    for (const disposeSlot of [...configDisposers]) {
      configDisposers.delete(disposeSlot)
      try {
        disposeSlot()
      } catch {
        // Idempotent slot disposers may already have run.
      }
    }
    clearInterval(timer)
    offReset?.()
  }

  const probe = async (): Promise<void> => {
    if (disposed || probing) return
    probing = true
    try {
      const result = await call(
        IM_CHANNEL,
        IM_ENDPOINT,
        { method: PROBE_METHOD, payload: {} },
        AbortSignal.timeout(PROBE_TIMEOUT_MS),
      )
      if (disposed) return
      if (result.ok || domainCodes.has(result.error.code)) mountSurfaces()
      else if (isHostRouteGone(result.error)) unmountSurfaces()
    } catch (error) {
      // DSH's RPC client rejects on a non-2xx answer instead of returning a WireResult.
      // Its HTTP 404 is the missing plugin route; every other thrown failure is transient.
      if (isHostRouteGone(error)) unmountSurfaces()
    } finally {
      probing = false
    }
  }

  if (options.config)
    configDisposers.add(slots.inject(options.config.name, options.config.register))
  mountSurfaces()
  const timer: ReturnType<typeof setInterval> = setInterval(() => void probe(), probeIntervalMs)
  void probe()
  if (options.on)
    offReset = options.on('connection/reset', () => {
      mountSurfaces()
      void probe()
    })
  effect(() => () => dispose(), 'coworker-im: dispose')

  return { probe, dispose }
}
