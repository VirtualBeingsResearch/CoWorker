import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const DOCKERFILE = path.join(ROOT, 'Dockerfile')
const COMPOSE_FILE = path.join(ROOT, 'docker-compose.yaml')
const ENTRYPOINT = path.join(ROOT, 'scripts/container-entrypoint.sh')
const PYPROJECT = path.join(ROOT, 'pyproject.toml')

const tmpDirs: string[] = []
afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Container image & compose definitions', () => {
  it('keeps Python 3.14 bookworm base with Node 24, pnpm, Chroma mem0 default, and TS CMD', () => {
    const dockerfile = readFileSync(DOCKERFILE, 'utf8')
    const pyproject = readFileSync(PYPROJECT, 'utf8')
    const compose = readFileSync(COMPOSE_FILE, 'utf8').replaceAll('\r\n', '\n')

    expect(dockerfile).toContain('FROM python:3.14-bookworm AS repository-bundle')
    expect(dockerfile).toContain('FROM python:3.14-bookworm AS base')
    expect(dockerfile).toContain('nodesource.com/node_24.x')
    expect(dockerfile).toContain('pnpm@10.19.0')
    expect(dockerfile).toContain('WITH_MEM0=true')
    expect(dockerfile).toContain('MEMORY_DEFAULT_BACKEND=mem0')
    expect(dockerfile).toContain('COWORKER_CHROMA_BIN=/opt/venv/bin/chroma')
    expect(dockerfile).toContain('pnpm install --frozen-lockfile')
    expect(dockerfile).toContain('pnpm exec playwright install --with-deps chromium')
    expect(dockerfile).toContain('pnpm run build')
    expect(dockerfile).toContain('CMD ["node", "/app/packages/server/dist/cli.js"]')
    expect(dockerfile).toContain('FROM base AS lite-offline')
    expect(dockerfile).toContain('MEMORY_DEFAULT_BACKEND=file')
    expect(dockerfile).not.toContain('CMD ["uv", "run", "coworker"]')

    expect(pyproject).toContain('package = false')
    expect(pyproject).toContain('dependencies = []')
    expect(pyproject).toContain('chromadb>=0.5')

    expect(compose).toContain('- "${COWORKER_WORKSPACE_SOURCE:-.}:/app"')
    expect(compose).toContain('\n  coworker-workspace:\n')
  })

  it('container-entrypoint.sh uses the TS runtime description and preserves POSIX structure', () => {
    const script = readFileSync(ENTRYPOINT, 'utf8').replaceAll('\r\n', '\n')
    expect(script.startsWith('#!/bin/sh\n')).toBe(true)
    expect(script).toContain('TypeScript server CLI')
    expect(script).not.toContain('"uv run coworker"')
  })
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

describe.skipIf(process.platform === 'win32')('container-entrypoint.sh execution on POSIX', () => {
  it('initializes git workspace from bundle, links data state, and launches in workspace cwd', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-ctr-'))
    tmpDirs.push(tmp)

    const repo = path.join(tmp, 'repo')
    mkdirSync(repo)
    git(repo, 'init', '--initial-branch=main')
    git(repo, 'config', 'user.name', 'Container Test')
    git(repo, 'config', 'user.email', 'container-test@example.com')
    writeFileSync(path.join(repo, 'app.txt'), 'bundled source\n', 'utf8')
    writeFileSync(path.join(repo, '.gitignore'), '/data\n', 'utf8')
    git(repo, 'add', 'app.txt', '.gitignore')
    git(repo, 'commit', '-m', 'initial')
    const bundle = path.join(tmp, 'repository.bundle')
    git(repo, 'bundle', 'create', bundle, '--all')

    const workspace = path.join(tmp, 'workspace')
    mkdirSync(workspace)
    const revFile = path.join(tmp, 'repository.revision')
    writeFileSync(revFile, 'trusted-image-revision\n', 'utf8')
    writeFileSync(
      path.join(workspace, '.coworker-image-workspace'),
      readFileSync(revFile, 'utf8'),
      'utf8',
    )
    writeFileSync(path.join(workspace, '.gitignore'), '/data\n', 'utf8')
    writeFileSync(path.join(workspace, 'app.txt'), 'image source\n', 'utf8')
    writeFileSync(path.join(workspace, 'stale.txt'), 'stale\n', 'utf8')

    const state = path.join(tmp, 'state')
    const output = path.join(tmp, 'cwd.txt')

    const res = spawnSync(
      ENTRYPOINT,
      ['/bin/sh', '-c', 'printf "%s" "$PWD" > "$COWORKER_TEST_OUTPUT"'],
      {
        env: {
          ...process.env,
          COWORKER_WORKSPACE_PATH: workspace,
          COWORKER_STATE_PATH: state,
          COWORKER_TEST_OUTPUT: output,
          COWORKER_REPOSITORY_BUNDLE: bundle,
          COWORKER_IMAGE_REVISION_FILE: revFile,
        },
        encoding: 'utf8',
      },
    )

    expect(res.status, res.stderr).toBe(0)
    expect(existsSync(path.join(workspace, '.git'))).toBe(true)
    expect(existsSync(path.join(workspace, '.coworker-image-workspace'))).toBe(false)
    expect(readFileSync(path.join(workspace, 'app.txt'), 'utf8')).toBe('bundled source\n')
    expect(existsSync(path.join(workspace, 'stale.txt'))).toBe(false)
    expect(realpathSync(path.join(workspace, 'data'))).toBe(realpathSync(state))
    expect(readFileSync(output, 'utf8')).toBe(workspace)
  })
})
