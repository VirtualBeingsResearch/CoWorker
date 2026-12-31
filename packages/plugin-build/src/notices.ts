import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Metafile } from 'esbuild'

export const PERMISSIVE_LICENCE = /^(MIT|Apache-2\.0|ISC|BSD-2-Clause|BSD-3-Clause)$/

const FIRST_PARTY_PATTERN = /^(?:@coworker\/|@virtualbeings\/)/

function packageDirectory(file: string, root: string): { name: string; directory: string } | null {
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

export function thirdPartyPackagesFromMetafileOutputs(
  metafiles: readonly Metafile[],
  root: string,
): Map<string, string> {
  const packages = new Map<string, string>()
  for (const metafile of metafiles) {
    for (const output of Object.values(metafile.outputs ?? {})) {
      for (const [file, info] of Object.entries(output.inputs ?? {})) {
        if (!(Number(info?.bytesInOutput) > 0)) continue
        const found = packageDirectory(file, root)
        if (!found || FIRST_PARTY_PATTERN.test(found.name)) continue
        packages.set(found.name, found.directory)
      }
    }
  }
  return packages
}

export async function writeThirdPartyNoticesFromMetafiles(
  metafiles: readonly Metafile[],
  root: string,
  outputPath: string,
  intro = 'This plugin web bundle includes the following third-party packages. Each is under a permissive licence; the build stops if one is not.',
): Promise<string> {
  const packages = thirdPartyPackagesFromMetafileOutputs(metafiles, root)
  const lines = ['# Third-party notices', '', intro, '']
  for (const [name, directory] of [...packages.entries()].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  )) {
    const manifest = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8')) as {
      version?: string
      license?: string
      repository?: { url?: string }
    }
    const licence = String(manifest.license ?? '')
    if (!PERMISSIVE_LICENCE.test(licence)) {
      throw new Error(`${name} is under ${licence || 'no stated licence'}`)
    }
    lines.push(
      `- ${name}@${manifest.version ?? '0.0.0'} — ${licence} — ${manifest.repository?.url ?? ''}`,
    )
  }
  const text = `${lines.join('\n')}\n`
  await writeFile(outputPath, text, 'utf8')
  return text
}
