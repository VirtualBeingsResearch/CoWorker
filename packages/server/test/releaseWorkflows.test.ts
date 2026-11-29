import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import YAML from 'yaml'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

function workflowText(name: string): string {
  return readFileSync(path.join(ROOT, '.github/workflows', name), 'utf8')
}

describe('CI and Release GitHub Workflows', () => {
  it('validates all workflow YAML syntax and removes deleted Python runtime/test invocations', () => {
    const files = [
      'ci.yml',
      'container-release.yml',
      'coworker-desktop-release.yml',
      'draft-release.yml',
      'prepare-release.yml',
      'release.yml',
      'warm-ci-caches.yml',
    ]
    for (const file of files) {
      const content = workflowText(file)
      expect(() => YAML.parse(content)).not.toThrow()
      expect(content).not.toContain('scripts/bump_version.py')
      expect(content).not.toContain('scripts/check_version.py')
      expect(content).not.toContain('scripts/finalize_changelog.py')
      expect(content).not.toContain('scripts/configure_tauri_updater.py')
      expect(content).not.toContain('scripts/prepare_desktop_release.py')
      expect(content).not.toContain('src/coworker/web')
      expect(content).not.toContain('pytest')
      expect(content).not.toContain('mypy')
      expect(content).not.toContain('ruff')
    }
  })

  it('ci.yml uses pnpm + TypeScript primary jobs and packages/server/public web bundle check', () => {
    const ci = workflowText('ci.yml')
    expect(ci).toContain('packages/server/public')
    expect(ci).toContain('pnpm run version:check')
    expect(ci).toContain('pnpm run build')
    expect(ci).toContain('pnpm run typecheck')
    expect(ci).toContain('pnpm test')
    expect(ci).toContain('pnpm run conformance')
    expect(ci).toContain('uv lock --check')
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
    expect(workflow).toContain('packages/server/package.json')
    expect(workflow).toContain('Build CoWorker Release Draft')
    expect(workflow).toContain('Publish CoWorker Release')
  })

  it('draft-release.yml rejects existing tags and dispatches candidate build', () => {
    const workflow = workflowText('draft-release.yml')
    expect(workflow).toContain('Run this workflow from the default branch')
    expect(workflow).toContain('already exists and is immutable')
    expect(workflow).toContain('is already published and cannot be revised')
    expect(workflow).toContain('gh workflow run coworker-desktop-release.yml')
    expect(workflow).toContain('--field release_tag="$RELEASE_TAG"')
    expect(workflow).not.toContain('gh workflow run container-release.yml')
  })

  it('release.yml publishes reviewed draft and triggers container + relay releases', () => {
    const workflow = workflowText('release.yml')
    expect(workflow).toContain('description: "Draft release tag to publish')
    expect(workflow).toContain('Expected a release draft for')
    expect(workflow).toContain('Rebuild the draft after the latest merge')
    expect(workflow).toContain('Publish a release draft from the default branch')
    expect(workflow).toContain('expected 12')
    expect(workflow).toContain('coworker-release-candidate-sha:$commit_sha')
    expect(workflow).toContain('git tag --annotate "$RELEASE_TAG"')
    expect(workflow).toContain('-f tag_name="$RELEASE_TAG"')
    expect(workflow).toContain('-F draft=false')
    expect(workflow).toContain(
      '--method DELETE "repos/$GITHUB_REPOSITORY/git/refs/tags/$CANDIDATE_TAG"',
    )
    expect(workflow).toContain('pnpm exec tsx scripts/finalize_changelog.ts')
    expect(workflow).toContain('gh workflow run container-release.yml')
    expect(workflow).toContain('--ref "$RELEASE_TAG"')
    expect(workflow.indexOf('-F draft=false')).toBeLessThan(
      workflow.indexOf('gh workflow run container-release.yml'),
    )
  })

  it('coworker-desktop-release.yml uses TypeScript release helpers cleanly', () => {
    const workflow = workflowText('coworker-desktop-release.yml')
    expect(workflow).toContain('pnpm run version:check')
    expect(workflow).toContain('pnpm exec tsx scripts/configure_tauri_updater.ts')
    expect(workflow).toContain('pnpm exec tsx scripts/prepare_desktop_release.ts')
    expect(workflow).toContain('Mark release candidate ready')
    expect(workflow).toContain('coworker-release-candidate-sha:$RELEASE_SHA')
  })
})
