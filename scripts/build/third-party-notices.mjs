/**
 * Third-party notice generation shared by the esbuild and Vite builds.
 *
 * The list comes from the files that were actually bundled, never from a
 * hand-maintained package list. Every bundled package must carry one of the
 * permissive licences accepted by the repository; the build fails otherwise.
 */
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const PERMISSIVE_LICENCE = /^(MIT|Apache-2\.0|ISC|BSD-2-Clause|BSD-3-Clause)$/

const firstParty = /^(?:@coworker\/|@virtualbeings\/)/

function packageDirectory(file, root) {
  const clean = file.replace(/^\0/, '').split('?')[0] ?? ''
  if (!clean) return null
  const parts = path.resolve(root, clean).split(path.sep)
  const at = parts.lastIndexOf('node_modules')
  if (at < 0) return null
  const rest = parts.slice(at + 1)
  let name = rest[0]
  let count = 1
  if (!name) return null
  if (name.startsWith('@')) {
    name = `${name}/${rest[1] ?? ''}`
    count = 2
  }
  if (!name) return null
  return {
    name,
    directory: parts.slice(0, at + 1 + count).join(path.sep),
  }
}

/** Package directories for the inputs of an esbuild metafile. */
export function thirdPartyPackagesFromInputs(inputs, root) {
  const packages = new Map()
  for (const file of Object.keys(inputs ?? {})) {
    const found = packageDirectory(file, root)
    if (!found || firstParty.test(found.name)) continue
    packages.set(found.name, found.directory)
  }
  return packages
}

/** Package directories for module ids collected by a bundler plugin. */
export function thirdPartyPackagesFromModuleIds(ids, root) {
  const packages = new Map()
  for (const file of ids) {
    if (typeof file !== 'string') continue
    const found = packageDirectory(file, root)
    if (!found || firstParty.test(found.name)) continue
    packages.set(found.name, found.directory)
  }
  return packages
}

/** Package directories contributed by a Rollup/Rolldown bundle, excluding tree-shaken JS modules. */
export function thirdPartyPackagesFromBundle(bundle, root) {
  const packages = new Map()
  const record = (file) => {
    if (typeof file !== 'string') return
    const found = packageDirectory(file, root)
    if (!found || firstParty.test(found.name)) return
    packages.set(found.name, found.directory)
  }
  for (const output of Object.values(bundle ?? {})) {
    if (!output || typeof output !== 'object') continue
    if (output.type === 'chunk') {
      for (const [file, info] of Object.entries(output.modules ?? {})) {
        // Vite extracts plain CSS imports into CSS assets and leaves a zero-length stub in the chunk.
        if (!(Number(info?.renderedLength) > 0) && !/\.css(?:$|\?)/i.test(file)) continue
        record(file)
      }
    } else if (output.type === 'asset') {
      const origins = Array.isArray(output.originalFileNames)
        ? output.originalFileNames
        : output.originalFileName
          ? [output.originalFileName]
          : []
      for (const file of origins) record(file)
    }
  }
  return packages
}

/** Package directories contributed by esbuild outputs, excluding fully tree-shaken inputs. */
export function thirdPartyPackagesFromMetafileOutputs(metafiles, root) {
  const packages = new Map()
  for (const metafile of metafiles ?? []) {
    for (const output of Object.values(metafile?.outputs ?? {})) {
      for (const [file, info] of Object.entries(output?.inputs ?? {})) {
        if (!(Number(info?.bytesInOutput) > 0)) continue
        const found = packageDirectory(file, root)
        if (!found || firstParty.test(found.name)) continue
        packages.set(found.name, found.directory)
      }
    }
  }
  return packages
}

/** Render and validate the notice for the given package directories. */
export async function renderThirdPartyNotices(packages, options = {}) {
  const lines = [
    options.title ?? '# Third-party notices',
    '',
    options.intro ??
      'This build bundles the following packages. Each is under a permissive licence; the build stops if one is not.',
    '',
  ]
  for (const [name, directory] of [...packages.entries()].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  )) {
    const manifest = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'))
    const licence = String(manifest.license ?? '')
    if (!PERMISSIVE_LICENCE.test(licence))
      throw new Error(`${name} is under ${licence || 'no stated licence'}`)
    lines.push(`- ${name}@${manifest.version} — ${licence} — ${manifest.repository?.url ?? ''}`)
  }
  return `${lines.join('\n')}\n`
}

/** Write the notice from an esbuild metafile. */
export async function writeThirdPartyNoticesFromMetafiles(metafiles, root, output, options) {
  const text = await renderThirdPartyNotices(
    thirdPartyPackagesFromMetafileOutputs(metafiles, root),
    options,
  )
  await writeFile(output, text, 'utf8')
  return text
}

/** Vite plugin that emits a notice derived from the final emitted bundle. */
export function thirdPartyNoticesPlugin({ root, fileName = 'THIRD_PARTY_NOTICES.md', ...options }) {
  return {
    name: 'coworker-third-party-notices',
    apply: 'build',
    async generateBundle(_options, bundle) {
      const packages = thirdPartyPackagesFromBundle(bundle, root)
      this.emitFile({
        type: 'asset',
        fileName,
        source: await renderThirdPartyNotices(packages, options),
      })
    },
  }
}
