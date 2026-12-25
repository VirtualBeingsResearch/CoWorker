/**
 * Regenerates `exportSurface.snapshot.json` from the current source surface.
 *
 * Usage (from the repository root):
 *   pnpm exec tsx packages/im-proto/test/updateExportSurface.ts
 *   pnpm exec prettier --write packages/im-proto/test/exportSurface.snapshot.json
 *
 * Do not use this to bless an unintended surface change. The snapshot is the
 * pre-split baseline contract for the six public package subpaths.
 */
import { writeFileSync } from 'node:fs'
import {
  PUBLIC_SUBPATHS,
  SNAPSHOT_PATH,
  builtDeclarationSurface,
  builtRuntimeSurface,
  hasBuiltPackage,
  serializeSnapshot,
  sourceDeclarationSurface,
  sourceRuntimeSurface,
  type ExportSurfaceSnapshot,
} from './exportSurface.helpers.js'

const runtimeExports = await sourceRuntimeSurface()
const declarationSurface = sourceDeclarationSurface()

if (hasBuiltPackage()) {
  const builtDeclarations = builtDeclarationSurface()
  const builtRuntime = await builtRuntimeSurface()
  for (const subpath of PUBLIC_SUBPATHS) {
    if (
      JSON.stringify(builtDeclarations?.[subpath]) !== JSON.stringify(declarationSurface[subpath])
    )
      throw new Error(`Built declarations disagree with source for ${subpath}; rebuild dist first`)
    if (JSON.stringify(builtRuntime?.[subpath]) !== JSON.stringify(runtimeExports[subpath]))
      throw new Error(
        `Built runtime exports disagree with source for ${subpath}; rebuild dist first`,
      )
  }
}

const snapshot: ExportSurfaceSnapshot = {
  format: 1,
  baseline: '76ba52ae pre-split (Phase 4d)',
  runtimeExports,
  declarationSurface,
}

writeFileSync(SNAPSHOT_PATH, serializeSnapshot(snapshot))
