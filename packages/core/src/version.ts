import { createRequire } from 'node:module'

let cachedVersion: string | null = null

const VERSION_RE = /^\d+\.\d+\.\d+/

/**
 * The release version of the running Coworker (root `package.json`), e.g.
 * `0.6.0`. Resolution survives every launch shape — TypeScript sources under
 * `tsx`, the compiled `dist` tree, and the bundled plugin `dist-pkg` — because
 * `check_version.ts` keeps all package manifests on one version. `unknown`
 * means no readable manifest next to this module, which is a packaging bug.
 */
export function coworkerVersion(): string {
  if (cachedVersion !== null) return cachedVersion
  const require = createRequire(import.meta.url)
  for (const candidate of ['../package.json', '../../package.json', './package.json']) {
    try {
      const version: unknown = require(candidate)['version']
      if (typeof version === 'string' && VERSION_RE.test(version)) {
        cachedVersion = version
        return cachedVersion
      }
    } catch {
      // Not this layout; try the next one.
    }
  }
  cachedVersion = 'unknown'
  return cachedVersion
}
