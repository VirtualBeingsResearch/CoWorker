import { getLogger } from '@coworker/logging'
import type { PluginLogger } from '@coworker/plugin-sdk'
import {
  CoworkerPluginHost as IsomorphicPluginHost,
  type CoworkerPluginHostOptions,
} from './coreHost.js'

export { ExtensionPointBus } from './extensionPoints.js'
export { PluginEventBus } from './eventBus.js'
export {
  loadExternalPlugins,
  type ExternalPluginLoadFailure,
  type ExternalPluginLoadResult,
  type LoadExternalPluginsOptions,
} from './externalLoader.js'
export type {
  CoworkerPluginHostOptions,
  PluginGraphChangedEvent,
  PluginHostTarget,
  PluginLoadFailureEntry,
  PluginToggleState,
} from './coreHost.js'

function createNodeDefaultLogger(): PluginLogger {
  const base = getLogger('plugin.host')
  const wrap = (logger: ReturnType<typeof getLogger>): PluginLogger => ({
    debug: (message, ...args) => logger.debug(message, ...args),
    info: (message, ...args) => logger.info(message, ...args),
    warn: (message, ...args) => logger.warn(message, ...args),
    error: (message, ...args) => logger.error(message, ...args),
    child: (name) => wrap(logger.child(name)),
  })
  return wrap(base)
}

/**
 * Node plugin host: identical semantics to the isomorphic core, with the
 * structured `@coworker/logging` logger wired as the default (callers may
 * still override via `options.logger`) and a host `target` of `'node'`.
 */
export class CoworkerPluginHost extends IsomorphicPluginHost {
  constructor(options: CoworkerPluginHostOptions = {}) {
    super({
      ...options,
      target: options.target ?? 'node',
      logger: options.logger ?? createNodeDefaultLogger(),
    })
  }
}
