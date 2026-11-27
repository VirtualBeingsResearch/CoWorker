import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:[-+][0-9A-Za-z.-]+)?$/
const PR_SUBJECT_RE = /^Pull request #\d+:\s*(.+)$/i
const RELEASE_SUBJECT_RE =
  /^(?:(?:build|chore|ci|docs)(?:\([^)]+\))?:\s*)?(?:bump(?: product)? version|prepare release|release|update changelog)\b/i

export interface BumpDeps {
  gitOutput?: (root: string, args: string[]) => string | null
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function replaceText(filePath: string, pattern: RegExp, repl: string): void {
  const text = readFileSync(filePath, 'utf8')
  const nextText = text.replace(pattern, repl)
  if (nextText === text) {
    throw new Error(`no version field matched in ${path.relative(ROOT, filePath)}`)
  }
  writeFileSync(filePath, nextText, 'utf8')
}

export function updatePackageJson(filePath: string, version: string): void {
  const data = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
  data['version'] = version
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

export function updatePackageLock(filePath: string, version: string): void {
  const data = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
  data['version'] = version
  const packages = data['packages']
  if (packages && typeof packages === 'object' && !Array.isArray(packages)) {
    const rootPkg = (packages as Record<string, unknown>)['']
    if (rootPkg && typeof rootPkg === 'object' && !Array.isArray(rootPkg)) {
      ;(rootPkg as Record<string, unknown>)['version'] = version
    }
  }
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

export function updateUvLock(filePath: string, version: string): void {
  if (!existsSync(filePath)) return
  const text = readFileSync(filePath, 'utf8')
  const pattern = /(\[\[package\]\]\r?\nname = "coworker"\r?\nversion = )"[^"]+"/m
  if (!pattern.test(text)) {
    // Minimal package=false uv.lock does not list coworker itself as a package entry.
    return
  }
  writeFileSync(filePath, text.replace(pattern, `$1"${version}"`), 'utf8')
}

export function updateCargoLock(filePath: string, version: string): void {
  for (const pkg of ['coworker-desktop-app', 'coworker-desktop-core']) {
    replaceText(
      filePath,
      new RegExp(
        `(\\[\\[package\\]\\]\\r?\\nname = "${escapeRegex(pkg)}"\\r?\\nversion = )"[^"]+"`,
        'm',
      ),
      `$1"${version}"`,
    )
  }
}

export function defaultGitOutput(root: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim()
  } catch {
    return null
  }
}

export function changelogRange(
  root: string,
  gitOutput: (root: string, args: string[]) => string | null = defaultGitOutput,
): string | null {
  const latestTag = gitOutput(root, [
    'describe',
    '--tags',
    '--match',
    'v[0-9]*',
    '--match',
    'coworker-desktop-v[0-9]*',
    '--abbrev=0',
  ])
  if (latestTag) {
    return `${latestTag}..HEAD`
  }
  const latestVersionCommit = gitOutput(root, ['log', '-1', '--format=%H', '--', 'VERSION'])
  if (latestVersionCommit) {
    return `${latestVersionCommit}..HEAD`
  }
  return null
}

export function normalizeChangelogSubject(subject: string): string | null {
  let normalized = subject.trim().replace(/\s+/g, ' ')
  const prMatch = PR_SUBJECT_RE.exec(normalized)
  if (prMatch?.[1]) {
    normalized = prMatch[1].trim()
  }
  if (!normalized || normalized.startsWith('Merge ') || RELEASE_SUBJECT_RE.test(normalized)) {
    return null
  }
  return normalized
}

export function collectChangelogItems(
  root: string,
  gitOutput: (root: string, args: string[]) => string | null = defaultGitOutput,
): string[] {
  const args = ['log', '--reverse', '--no-merges', '--format=%s']
  const range = changelogRange(root, gitOutput)
  if (range) args.push(range)
  const output = gitOutput(root, args)
  if (!output) return []

  const items: string[] = []
  const seen = new Set<string>()
  for (const line of output.split(/\r?\n/)) {
    const item = normalizeChangelogSubject(line)
    if (item && !seen.has(item)) {
      items.push(item)
      seen.add(item)
    }
  }
  return items
}

export function generatedChangelogBody(
  root: string,
  gitOutput: (root: string, args: string[]) => string | null = defaultGitOutput,
): string {
  const items = collectChangelogItems(root, gitOutput)
  return items.length === 0 ? '- TODO' : items.map((item) => `- ${item}`).join('\n')
}

export function upsertChangelogSection(text: string, version: string, body: string): string {
  const heading = `## ${version} - Unreleased`
  const section = `${heading}\n\n${body}\n\n`
  const headingRe = new RegExp(`^##\\s+${escapeRegex(version)}\\s+-\\s+Unreleased\\s*$`, 'm')
  const match = headingRe.exec(text)

  if (match && match.index !== undefined) {
    const afterStart = match.index + match[0].length
    const nextMatch = /^##\s+/m.exec(text.slice(afterStart))
    const sectionEnd = nextMatch ? afterStart + nextMatch.index : text.length
    const existingBody = text.slice(afterStart, sectionEnd).trim()
    if (existingBody && existingBody !== '- TODO') {
      return text
    }
    return `${(text.slice(0, match.index) + section + text.slice(sectionEnd).replace(/^\n+/, '')).trimEnd()}\n`
  }

  const unreleasedRe = /^##\s+Unreleased\s*$/im
  const unreleasedMatch = unreleasedRe.exec(text)
  if (unreleasedMatch && unreleasedMatch.index !== undefined) {
    const afterStart = unreleasedMatch.index + unreleasedMatch[0].length
    const nextMatch = /^##\s+/m.exec(text.slice(afterStart))
    const sectionEnd = nextMatch ? afterStart + nextMatch.index : text.length
    const unreleasedBody = text.slice(afterStart, sectionEnd).trim()
    const releaseBody = unreleasedBody && unreleasedBody !== '- TODO' ? unreleasedBody : body
    const replacement = `## Unreleased\n\n## ${version} - Unreleased\n\n${releaseBody}\n\n`
    return `${(text.slice(0, unreleasedMatch.index) + replacement + text.slice(sectionEnd).replace(/^\n+/, '')).trimEnd()}\n`
  }

  if (text.startsWith('# Changelog')) {
    const titleEnd = text.indexOf('\n')
    if (titleEnd === -1) {
      return `# Changelog\n\n${section}`.trimEnd() + '\n'
    }
    const title = text.slice(0, titleEnd + 1)
    const rest = text.slice(titleEnd + 1).replace(/^\n+/, '')
    return `${`${title}\n${section}${rest}`.trimEnd()}\n`
  }

  return `${`# Changelog\n\n${section}${text.replace(/^\n+/, '')}`.trimEnd()}\n`
}

export function finalizeChangelogSection(
  text: string,
  version: string,
  releasedOn: string,
): string {
  const headingRe = new RegExp(
    `^(##[ \\t]+${escapeRegex(version)}[ \\t]+-[ \\t]+)Unreleased[ \\t]*$`,
    'im',
  )
  const finalized = text.replace(headingRe, `$1${releasedOn}`)
  if (finalized !== text) {
    return finalized
  }

  const finalizedHeadingRe = new RegExp(
    `^##[ \\t]+${escapeRegex(version)}[ \\t]+-[ \\t]+${escapeRegex(releasedOn)}[ \\t]*$`,
    'm',
  )
  if (finalizedHeadingRe.test(text)) {
    return text
  }
  throw new Error(`no unreleased changelog section found for ${version}`)
}

export function ensureChangelog(version: string, root: string = ROOT, deps: BumpDeps = {}): void {
  const changelogPath = path.join(root, 'CHANGELOG.md')
  if (!existsSync(changelogPath)) {
    writeFileSync(changelogPath, '# Changelog\n', 'utf8')
  }
  const text = readFileSync(changelogPath, 'utf8')
  const body = generatedChangelogBody(root, deps.gitOutput ?? defaultGitOutput)
  writeFileSync(changelogPath, upsertChangelogSection(text, version, body), 'utf8')
}

export function bumpVersion(version: string, root: string = ROOT, deps: BumpDeps = {}): void {
  if (!SEMVER_RE.test(version)) {
    throw new Error(`invalid semver version: ${version}`)
  }

  writeFileSync(path.join(root, 'VERSION'), `${version}\n`, 'utf8')
  if (existsSync(path.join(root, 'package.json'))) {
    updatePackageJson(path.join(root, 'package.json'), version)
  }
  const packagesDir = path.join(root, 'packages')
  if (existsSync(packagesDir)) {
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const pkgJson = path.join(packagesDir, entry.name, 'package.json')
      if (existsSync(pkgJson)) {
        updatePackageJson(pkgJson, version)
      }
    }
  }
  if (existsSync(path.join(root, 'pyproject.toml'))) {
    replaceText(path.join(root, 'pyproject.toml'), /^version = "[^"]+"/m, `version = "${version}"`)
  }
  updateUvLock(path.join(root, 'uv.lock'), version)
  replaceText(path.join(root, 'Cargo.toml'), /^version = "[^"]+"/m, `version = "${version}"`)
  updateCargoLock(path.join(root, 'Cargo.lock'), version)
  replaceText(
    path.join(root, 'apps/coworker-desktop/desktop/src-tauri/tauri.conf.json'),
    /("version": )"[^"]+"/,
    `$1"${version}"`,
  )
  updatePackageJson(path.join(root, 'apps/coworker-desktop/desktop/package.json'), version)
  updatePackageLock(path.join(root, 'apps/coworker-desktop/desktop/package-lock.json'), version)
  updatePackageJson(path.join(root, 'web/package.json'), version)
  updatePackageLock(path.join(root, 'web/package-lock.json'), version)
  ensureChangelog(version, root, deps)
}

export function main(argv: string[] = process.argv.slice(2)): number {
  const version = argv[0]
  if (argv.length !== 1 || !version || !SEMVER_RE.test(version)) {
    console.error('usage: tsx scripts/bump_version.ts <semver>')
    return 2
  }
  bumpVersion(version, ROOT)
  return 0
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  process.exitCode = main()
}
