import { existsSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BUILD_STAMP_VERSION,
  buildStampPath,
  compiledEntryPoint,
  computeBuildHash,
  headCommit,
  writeBuildStamp,
} from '../packages/server/src/buildStamp.js'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const USAGE = 'usage: tsx scripts/build-stamp.ts <begin|finish>'

/** Drops the stamp of the previous build, so a failed or interrupted build leaves none behind. */
export function begin(root: string = ROOT): number {
  rmSync(buildStampPath(path.dirname(compiledEntryPoint(root))), { force: true })
  return 0
}

/** Records the sources of a build that has just completed. */
export function finish(root: string = ROOT): number {
  const entry = compiledEntryPoint(root)
  if (!existsSync(entry)) {
    console.error(`error: ${path.relative(root, entry)} is missing; there is no build to stamp`)
    return 1
  }
  writeBuildStamp(path.dirname(entry), {
    v: BUILD_STAMP_VERSION,
    hash: computeBuildHash(root),
    commit: headCommit(root),
    builtAt: new Date().toISOString(),
  })
  return 0
}

export function main(argv: string[] = process.argv.slice(2), root: string = ROOT): number {
  const command = argv[0]
  if (command === 'begin') return begin(root)
  if (command === 'finish') return finish(root)
  console.error(USAGE)
  return 2
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  process.exitCode = main()
}
