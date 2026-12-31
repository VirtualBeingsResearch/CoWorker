export declare const PERMISSIVE_LICENCE: RegExp
export interface NoticeOptions {
  title?: string
  intro?: string
}
export declare function thirdPartyPackagesFromInputs(
  inputs: Record<string, unknown> | undefined,
  root: string,
): Map<string, string>
export declare function thirdPartyPackagesFromModuleIds(
  ids: Iterable<string>,
  root: string,
): Map<string, string>
export declare function thirdPartyPackagesFromBundle(
  bundle: Record<string, unknown> | undefined,
  root: string,
): Map<string, string>
export declare function thirdPartyPackagesFromMetafileOutputs(
  metafiles: readonly unknown[],
  root: string,
): Map<string, string>
export declare function renderThirdPartyNotices(
  packages: Map<string, string>,
  options?: NoticeOptions,
): Promise<string>
export declare function writeThirdPartyNoticesFromMetafiles(
  metafiles: readonly unknown[],
  root: string,
  output?: string,
  options?: NoticeOptions,
): Promise<string>
export declare function thirdPartyNoticesPlugin(options: {
  root: string
  fileName?: string
  title?: string
  intro?: string
}): {
  name: string
  apply: 'build'
  generateBundle(options: unknown, bundle: Record<string, unknown>): Promise<void>
}
