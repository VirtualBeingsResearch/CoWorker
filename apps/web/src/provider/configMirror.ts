import type { Dispose } from '@coworker/plugin-sdk'
import type { WebConfigPatchPayload, WebConfigSnapshot } from '@coworker/web-contracts'
import { adminApi } from '../api/client'

export interface AdminConfigMirrorResponse {
  config?: Record<string, unknown>
  overrides?: Record<string, unknown>
  secret_status?: Record<string, unknown>
  overridden_fields?: string[]
  hot_reloadable?: string[]
  override_path?: string
  pending_restart?: boolean
}

export interface ConfigMirrorController {
  getSnapshot(): WebConfigSnapshot
  subscribe(listener: () => void): Dispose
  refresh(): Promise<void>
  patch(payload: WebConfigPatchPayload): Promise<unknown>
  patchPluginConfig(pluginId: string, partial: Record<string, unknown>): Promise<unknown>
  patchLegacyGroup(group: string, partial: Record<string, unknown>): Promise<unknown>
}

const EMPTY_CONFIG_SNAPSHOT: WebConfigSnapshot = {
  loaded: false,
  config: {},
  overrides: {},
  secretStatus: {},
  pendingRestart: false,
  error: null,
  overriddenFields: [],
  hotReloadable: [],
  overridePath: '',
}

/**
 * Single reactive mirror of `/api/admin/config` shared by `WEB_CONFIG_SERVICE`
 * and declarative Tier 1 settings panels. Keeps `overrides`, `overridden_fields`,
 * `hot_reloadable`, and `secret_status` synchronized across saves and SSE updates.
 */
export function createConfigMirror(options: {
  readonly surface: 'admin' | 'public'
  readonly request?: <T = unknown>(path: string, init?: RequestInit) => Promise<T>
  readonly onPatched?: (groups: readonly string[]) => void
}): ConfigMirrorController {
  const request = options.request ?? adminApi
  let snapshot: WebConfigSnapshot = EMPTY_CONFIG_SNAPSHOT
  const listeners = new Set<() => void>()

  const publish = (next: WebConfigSnapshot) => {
    snapshot = next
    for (const listener of [...listeners]) listener()
  }

  const refresh = async (): Promise<void> => {
    if (options.surface !== 'admin') return
    try {
      const result = await request<AdminConfigMirrorResponse>('/api/admin/config')
      publish({
        loaded: true,
        config: result.config ?? {},
        overrides: result.overrides ?? {},
        secretStatus: result.secret_status ?? {},
        pendingRestart: Boolean(result.pending_restart),
        error: null,
        overriddenFields: Array.isArray(result.overridden_fields) ? result.overridden_fields : [],
        hotReloadable: Array.isArray(result.hot_reloadable) ? result.hot_reloadable : [],
        overridePath: typeof result.override_path === 'string' ? result.override_path : '',
      })
    } catch (error) {
      publish({
        ...snapshot,
        loaded: true,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const patch = async (payload: WebConfigPatchPayload): Promise<unknown> => {
    if (options.surface !== 'admin') {
      throw new Error('Config patching is only available on the admin surface')
    }
    const result = await request('/api/admin/config', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    })
    await refresh()
    const groups = new Set<string>(Object.keys(payload.changes ?? {}))
    for (const key of Object.keys(payload.secrets ?? {})) {
      const group = key.split('.')[0]
      if (group) groups.add(group)
    }
    for (const key of payload.clear_overrides ?? []) {
      const group = key.split('.')[0]
      if (group) groups.add(group)
    }
    options.onPatched?.([...groups])
    return result
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    refresh,
    patch,
    patchPluginConfig: (pluginId, partial) =>
      patch({ changes: { plugins: { config: { [pluginId]: partial } } } }),
    patchLegacyGroup: (group, partial) => patch({ changes: { [group]: partial } }),
  }
}

export function isPathHotReloadable(
  hotReloadable: readonly string[] | undefined,
  path: string,
): boolean {
  if (!hotReloadable || hotReloadable.length === 0) return false
  return hotReloadable.some((entry) => path === entry || path.startsWith(`${entry}.`))
}
