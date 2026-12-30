/**
 * Root entry point (Node). Re-exports the Node host assembly for 100%
 * backward compatibility; browser consumers must import
 * `@coworker/plugin-host/browser`, which excludes every `node:*` dependency.
 */
export {
  CoworkerPluginHost,
  ExtensionPointBus,
  PluginEventBus,
  loadExternalPlugins,
  type CoworkerPluginHostOptions,
  type ExternalPluginLoadFailure,
  type ExternalPluginLoadResult,
  type LoadExternalPluginsOptions,
  type PluginGraphChangedEvent,
  type PluginHostTarget,
  type PluginLoadFailureEntry,
  type PluginToggleState,
} from './node.js'
