import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractPluginWebManifestVersion } from './lib/pluginWebManifest.js'
import { isMainModule } from './lib/execTool.mjs'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:[-+][0-9A-Za-z.-]+)?$/
const RELEASE_TAG_RE = /^v(?<version>(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?)$/

function readJson(filePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
}

export function releaseTagVersion(refType: string, refName: string): string | null {
  if (refType !== 'tag') return null
  const match = RELEASE_TAG_RE.exec(refName)
  if (!match?.groups?.['version']) {
    throw new Error('release tag must match vX.Y.Z or vX.Y.Z-prerelease without build metadata')
  }
  return match.groups['version']
}

export function matchTomlVersion(filePath: string): string {
  const text = readFileSync(filePath, 'utf8')
  const match = /^version = "([^"]+)"/m.exec(text)
  if (!match?.[1]) {
    throw new Error(`missing version in ${filePath}`)
  }
  return match[1]
}

export function matchUvLockCoworkerVersion(filePath: string): string | null {
  if (!existsSync(filePath)) return null
  const text = readFileSync(filePath, 'utf8')
  const match = /^\[\[package\]\]\r?\nname = "coworker"\r?\nversion = "([^"]+)"/m.exec(text)
  return match?.[1] ?? null
}

export function checkVersions(
  options: {
    root?: string
    env?: NodeJS.ProcessEnv
  } = {},
): { ok: boolean; version: string; errors: string[] } {
  const root = options.root ?? ROOT
  const env = options.env ?? process.env
  const expected = readFileSync(path.join(root, 'VERSION'), 'utf8').trim()
  const errors: string[] = []
  const check = (label: string, actual: string) => {
    if (actual !== expected) {
      errors.push(`${label}: expected ${expected}, got ${actual}`)
    }
  }

  if (!SEMVER_RE.test(expected)) {
    errors.push(`VERSION is not SemVer: ${expected}`)
  }

  if (existsSync(path.join(root, 'package.json'))) {
    check('package.json', String(readJson(path.join(root, 'package.json'))['version'] ?? ''))
  }
  for (const group of ['packages', 'plugins']) {
    const groupDir = path.join(root, group)
    if (!existsSync(groupDir)) continue
    for (const entry of readdirSync(groupDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isDirectory()) continue
      const pkgJsonPath = path.join(groupDir, entry.name, 'package.json')
      if (existsSync(pkgJsonPath)) {
        check(`${group}/${entry.name}/package.json`, String(readJson(pkgJsonPath)['version'] ?? ''))
      }
      if (group === 'plugins') {
        const webEntryPath = path.join(groupDir, entry.name, 'src', 'web', 'index.tsx')
        if (existsSync(webEntryPath)) {
          const label = `${group}/${entry.name}/src/web/index.tsx`
          const webVersion = extractPluginWebManifestVersion(readFileSync(webEntryPath, 'utf8'))
          if (webVersion === null) {
            errors.push(`${label}: missing manifest.version`)
          } else {
            check(label, webVersion)
          }
        }
      }
    }
  }

  if (existsSync(path.join(root, 'pyproject.toml'))) {
    check('pyproject.toml', matchTomlVersion(path.join(root, 'pyproject.toml')))
  }
  const uvCoworkerVer = matchUvLockCoworkerVersion(path.join(root, 'uv.lock'))
  if (uvCoworkerVer !== null) {
    check('uv.lock', uvCoworkerVer)
  }

  const webPkgPath = path.join(root, 'apps', 'web', 'package.json')
  check('apps/web/package.json', String(readJson(webPkgPath)['version'] ?? ''))

  const refType = env['GITHUB_REF_TYPE'] ?? ''
  const refName = env['GITHUB_REF_NAME'] ?? ''
  try {
    const tagVersion = releaseTagVersion(refType, refName)
    if (tagVersion !== null) {
      check('GITHUB_REF_NAME', tagVersion)
    }
  } catch (err) {
    errors.push(`GITHUB_REF_NAME: ${err instanceof Error ? err.message : String(err)}`)
  }

  return { ok: errors.length === 0, version: expected, errors }
}

export function main(env: NodeJS.ProcessEnv = process.env): number {
  const result = checkVersions({ root: ROOT, env })
  if (!result.ok) {
    for (const err of result.errors) {
      console.error(err)
    }
    return 1
  }
  console.log(`version ok: ${result.version}`)
  return 0
}

const isEntrypoint = isMainModule(import.meta.url)
if (isEntrypoint) {
  process.exitCode = main()
}
