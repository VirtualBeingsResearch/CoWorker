import { describe, expect, it } from 'vitest'
import {
  PUBLIC_SUBPATHS,
  builtDeclarationSurface,
  builtRuntimeSurface,
  hasBuiltPackage,
  readSnapshot,
  sourceDeclarationSurface,
  sourceRuntimeSurface,
} from './exportSurface.helpers.js'

const snapshot = readSnapshot()

describe('@virtualbeings/im-proto export surface', () => {
  it('keeps the runtime export keys of all six public subpaths unchanged', async () => {
    expect(await sourceRuntimeSurface()).toEqual(snapshot.runtimeExports)
  })

  it('keeps the public declaration names and kinds of all six public subpaths unchanged', () => {
    expect(sourceDeclarationSurface()).toEqual(snapshot.declarationSurface)
  })

  it('declares every runtime export in the declaration surface', async () => {
    const runtime = await sourceRuntimeSurface()
    for (const subpath of PUBLIC_SUBPATHS) {
      const declared = new Set(snapshot.declarationSurface[subpath].map((entry) => entry.name))
      const missing = runtime[subpath].filter((name) => !declared.has(name))
      expect(missing, `${subpath} has runtime exports missing from its declarations`).toEqual([])
    }
  })

  it('keeps the built dist declaration surface unchanged when dist exists', () => {
    if (!hasBuiltPackage()) return
    expect(builtDeclarationSurface()).toEqual(snapshot.declarationSurface)
  })

  it('keeps the built dist runtime export keys unchanged when dist exists', async () => {
    if (!hasBuiltPackage()) return
    expect(await builtRuntimeSurface()).toEqual(snapshot.runtimeExports)
  })
})
