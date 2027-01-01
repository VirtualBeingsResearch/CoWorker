import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import YAML from 'yaml'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function workflowText(name: string): string {
  return readFileSync(path.join(ROOT, '.github/workflows', name), 'utf8')
}

function releaseStaticAllowlist(workflow: string): string[] {
  const block = workflow.match(
    /for path in \\\r?\n([\s\S]*?)\r?\n\s*do\r?\n\s*allowed\["\$path"\]=1/,
  )
  if (!block) throw new Error('prepare-release.yml version file allowlist was not found')
  return (block[1] ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\\$/, '').trim())
    .filter(Boolean)
}

function releaseDynamicAllowlistSpecs(workflow: string): string[] {
  const match = workflow.match(/git ls-files -z -- ([^\r\n]+)/)
  if (!match) throw new Error('prepare-release.yml dynamic manifest allowlist was not found')
  return Array.from(match[1]!.matchAll(/'([^']+)'/g), (entry) => entry[1]!)
}

function listTrackedByPathspecs(cwd: string, specs: readonly string[]): string[] {
  const output = execFileSync('git', ['ls-files', '-z', '--', ...specs], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  })
  return output.split('\0').filter(Boolean).sort()
}

function workspaceGroupManifests(group: 'packages' | 'plugins'): string[] {
  const dir = path.join(ROOT, group)
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && existsSync(path.join(dir, entry.name, 'package.json')),
    )
    .map((entry) => `${group}/${entry.name}/package.json`)
    .sort()
}

const WORKFLOWS = [
  'ci.yml',
  'container-release.yml',
  'draft-release.yml',
  'prepare-release.yml',
  'relay-release.yml',
  'release.yml',
  'warm-ci-caches.yml',
]

describe('CI and Release GitHub Workflows', () => {
  it('validates all workflow YAML syntax and removes deleted runtime/test invocations', () => {
    for (const file of WORKFLOWS) {
      const content = workflowText(file)
      expect(() => YAML.parse(content), file).not.toThrow()
      expect(content, file).not.toContain('scripts/bump_version.py')
      expect(content, file).not.toContain('scripts/check_version.py')
      expect(content, file).not.toContain('scripts/finalize_changelog.py')
      expect(content, file).not.toContain('scripts/configure_tauri_updater.py')
      expect(content, file).not.toContain('scripts/prepare_desktop_release.py')
      expect(content, file).not.toContain('src/coworker/web')
      expect(content, file).not.toContain('pytest')
      expect(content, file).not.toContain('mypy')
      expect(content, file).not.toContain('ruff')
    }
  })

  it('removes the legacy desktop release workflow and Rust/desktop jobs', () => {
    for (const file of WORKFLOWS) {
      const content = workflowText(file)
      expect(content, file).not.toContain('coworker-desktop-release.yml')
      expect(content, file).not.toContain('apps/coworker-desktop')
      expect(content, file).not.toContain('cargo ')
      expect(content, file).not.toContain('dtolnay/rust-toolchain')
    }
  })

  it('ci.yml uses pnpm + TypeScript primary jobs and packages/server/public web bundle check', () => {
    const ci = workflowText('ci.yml')
    expect(ci).toContain('packages/server/public')
    expect(ci).toContain('pnpm install --frozen-lockfile --filter @coworker/web...')
    expect(ci).toContain('pnpm run web:test')
    expect(ci).toContain('pnpm run web:build')
    expect(ci).toContain('pnpm run version:check')
    expect(ci).toContain('pnpm run build')
    expect(ci).toContain('pnpm run typecheck')
    expect(ci).toContain('pnpm test')
    expect(ci).toContain('pnpm run conformance')
    expect(ci).toContain('uv lock --check')
    expect(ci).toContain('go_relay:')
    expect(ci).not.toContain('name: Rust')
    expect(ci).not.toContain('Frontend (${{ matrix.name }})')
  })

  it('prepare-release.yml bumps versions with TS scripts and restricts generated diff allowlist', () => {
    const workflow = workflowText('prepare-release.yml')
    expect(workflow).toContain('description: "Release version without the v prefix')
    expect(workflow).toContain('pnpm exec tsx scripts/bump_version.ts "$RELEASE_VERSION"')
    expect(workflow).toContain('pnpm run version:check')
    expect(workflow).toContain('Validate release pull request token')
    expect(workflow).toContain('Missing RELEASE_PR_TOKEN')
    expect(workflow).toContain('GH_TOKEN: ${{ secrets.RELEASE_PR_TOKEN }}')
    expect(workflow).toContain('gh pr create')
    expect(workflow).toContain('gh workflow run ci.yml --repo "$GITHUB_REPOSITORY"')
    expect(workflow).toContain('Refusing generated change outside the version file allowlist')
    expect(workflow).toContain('git ls-files --others --exclude-standard -z')
    expect(workflow).toContain('Refusing untracked file generated during release preparation')

    const staticAllowlist = releaseStaticAllowlist(workflow)
    expect(staticAllowlist).toEqual([
      'VERSION',
      'package.json',
      'apps/web/package.json',
      'pyproject.toml',
      'uv.lock',
      'CHANGELOG.md',
    ])
    const dynamicSpecs = releaseDynamicAllowlistSpecs(workflow)
    expect(dynamicSpecs).toEqual([
      ':(glob)packages/*/package.json',
      ':(glob)plugins/*/package.json',
    ])
    if (existsSync(path.join(ROOT, '.git'))) {
      expect(listTrackedByPathspecs(ROOT, dynamicSpecs)).toEqual(
        [...workspaceGroupManifests('packages'), ...workspaceGroupManifests('plugins')].sort(),
      )
    }
    expect(staticAllowlist).not.toContain('web/package.json')
    expect(staticAllowlist).not.toContain('web/package-lock.json')
    expect(workflow).not.toMatch(/^\s*web\/package(?:-lock)?\.json\s*\\?$/m)
    expect(workflow).not.toContain('Cargo.toml')
    expect(workflow).not.toContain('apps/coworker-desktop')
    expect(workflow).toContain('Build CoWorker Release Draft')
    expect(workflow).toContain('Publish CoWorker Release')
  })

  it('prepare-release.yml dynamic allowlist pathspecs match only tracked single-level manifests', () => {
    const workflow = workflowText('prepare-release.yml')
    const dynamicSpecs = releaseDynamicAllowlistSpecs(workflow)
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-release-allowlist-'))
    tempDirs.push(dir)

    execFileSync('git', ['init', '-q'], {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const write = (rel: string) => {
      const full = path.join(dir, rel)
      mkdirSync(path.dirname(full), { recursive: true })
      writeFileSync(full, '{"version":"1.0.0"}\n', 'utf8')
    }
    for (const tracked of [
      'packages/alpha/package.json',
      'plugins/beta/package.json',
      'packages/alpha/test/fixtures/package.json',
      'plugins/beta/nested/package.json',
      'web/package.json',
      'apps/web/package.json',
    ]) {
      write(tracked)
    }
    execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '.'], {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    write('plugins/untracked/package.json')

    expect(listTrackedByPathspecs(dir, dynamicSpecs)).toEqual([
      'packages/alpha/package.json',
      'plugins/beta/package.json',
    ])
  })

  it('ci.yml builds the web bundle on pnpm and enforces the Web browser tests', () => {
    const ci = workflowText('ci.yml')
    const webBundle = ci.slice(
      ci.indexOf('  web_bundle:'),
      ci.indexOf('  update_dependabot_bundle:'),
    )
    expect(webBundle).toContain('pnpm/action-setup@v4')
    expect(webBundle).toContain('version: 10.19.0')
    expect(webBundle).toContain('cache: pnpm')
    expect(webBundle).toContain('cache-dependency-path: pnpm-lock.yaml')
    expect(webBundle.indexOf('pnpm/action-setup@v4')).toBeLessThan(
      webBundle.indexOf('actions/setup-node@v7'),
    )
    expect(webBundle).toContain('pnpm install --frozen-lockfile --filter @coworker/web...')
    expect(webBundle).toContain('pnpm run web:test')
    expect(webBundle).toContain('pnpm run web:build')
    expect(webBundle).not.toContain('cache: npm')
    expect(webBundle).not.toContain('npm ci')
    expect(webBundle).not.toContain('npm run build')
    expect(webBundle).not.toContain('web/package-lock.json')
    expect(webBundle).toContain('git add -- packages/server/public')
    expect(webBundle).toContain(
      "Run 'pnpm install && pnpm run web:build' and commit packages/server/public/.",
    )

    const tsRuntime = ci.slice(ci.indexOf('  ts_runtime:'), ci.indexOf('  container_lock:'))
    expect(tsRuntime).toContain('Test Web (with Chromium)')
    expect(tsRuntime).toContain('WEB_BROWSER_TEST_REQUIRED: "1"')
    expect(tsRuntime).toContain('pnpm run web:test')
    expect(tsRuntime.indexOf('Test Web (with Chromium)')).toBeLessThan(
      tsRuntime.indexOf('Run conformance suite'),
    )
  })

  it('warm-ci-caches.yml drops the retired npm Web cache and relies on the pnpm store', () => {
    const content = workflowText('warm-ci-caches.yml')
    const warm = YAML.parse(content) as { jobs: Record<string, unknown> }
    expect(warm.jobs.ts_workspace).toBeDefined()
    expect(warm.jobs.node).toBeUndefined()
    expect(content).toContain('cache: pnpm')
    expect(content).toContain('cache-dependency-path: pnpm-lock.yaml')
    expect(content).not.toContain('Web npm cache')
    expect(content).not.toContain('cache: npm')
    expect(content).not.toContain('web/package-lock.json')
  })

  it('dependabot.yml watches only the root npm workspace', () => {
    const content = readFileSync(path.join(ROOT, '.github/dependabot.yml'), 'utf8')
    const config = YAML.parse(content) as {
      updates: Array<{ 'package-ecosystem': string; directories?: string[] }>
    }
    const npm = config.updates.find((update) => update['package-ecosystem'] === 'npm')
    expect(npm?.directories).toEqual(['/'])
    expect(content).not.toContain('- /web')
  })

  it('draft-release.yml creates a revisable candidate draft without desktop artifacts', () => {
    const workflow = workflowText('draft-release.yml')
    expect(workflow).toContain('Run this workflow from the default branch')
    expect(workflow).toContain('already exists and is immutable')
    expect(workflow).toContain('is already published and cannot be revised')
    expect(workflow).toContain('candidate_tag="release-candidate-$RELEASE_TAG"')
    expect(workflow).toContain('gh api --method POST "repos/$GITHUB_REPOSITORY/releases"')
    expect(workflow).toContain('-F draft=true')
    expect(workflow).toContain('releases/generate-notes')
    expect(workflow).not.toContain('gh workflow run container-release.yml')
    expect(workflow).not.toContain('coworker-desktop-release.yml')
    expect(workflow).not.toContain('notarize_macos')
  })

  it('release.yml publishes the reviewed draft and triggers container + relay releases', () => {
    const workflow = workflowText('release.yml')
    expect(workflow).toContain('description: "Release tag to publish')
    expect(workflow).toContain('Expected a release draft for')
    expect(workflow).toContain('Rebuild the draft after the latest merge')
    expect(workflow).toContain('Publish a release draft from the default branch')
    expect(workflow).not.toContain('expected 12')
    expect(workflow).not.toContain('coworker-release-candidate-sha')
    expect(workflow).toContain('git tag --annotate "$RELEASE_TAG"')
    expect(workflow).toContain('-f tag_name="$RELEASE_TAG"')
    expect(workflow).toContain('-F draft=false')
    expect(workflow).toContain(
      '--method DELETE "repos/$GITHUB_REPOSITORY/git/refs/tags/$CANDIDATE_TAG"',
    )
    expect(workflow).toContain('pnpm exec tsx scripts/finalize_changelog.ts')
    expect(workflow).toContain('gh workflow run container-release.yml')
    expect(workflow).toContain('gh workflow run relay-release.yml')
    expect(workflow).toContain('--ref "$RELEASE_TAG"')
    expect(workflow.indexOf('-F draft=false')).toBeLessThan(
      workflow.indexOf('gh workflow run container-release.yml'),
    )
  })
})
