import {
  CoworkerPluginHost as IsomorphicPluginHost,
  type CoworkerPluginHostOptions,
} from './coreHost.js'

export { ExtensionPointBus } from './extensionPoints.js'
export { PluginEventBus } from './eventBus.js'
export type {
  CoworkerPluginHostOptions,
  PluginGraphChangedEvent,
  PluginHostTarget,
  PluginLoadFailureEntry,
  PluginToggleState,
} from './coreHost.js'

/**
 * Browser plugin host: the isomorphic core with a host `target` of
 * `'browser'` (so Node-only plugins are rejected before `apply()`) and the
 * lightweight console logger as the default. This entry point intentionally
 * excludes `loadExternalPlugins` and `@coworker/logging`, keeping the bundle
 * free of every `node:*` import.
 */
export class CoworkerPluginHost extends IsomorphicPluginHost {
  constructor(options: CoworkerPluginHostOptions = {}) {
    super({ ...options, target: options.target ?? 'browser' })
  }
}
