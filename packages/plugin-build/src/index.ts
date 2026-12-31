export {
  assertNoBundledSharedModules,
  buildPluginWeb,
  type PluginWebBuildOptions,
  type PluginWebBuildResult,
  type PluginWebManifest,
} from './builder.js'
export { cssModulesPlugin, generateScopedClassName, transformCssModule } from './cssModules.js'
export {
  PERMISSIVE_LICENCE,
  thirdPartyPackagesFromMetafileOutputs,
  writeThirdPartyNoticesFromMetafiles,
} from './notices.js'
