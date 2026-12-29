import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'
import { afterEach, describe, expect, it, vi } from 'vitest'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const DOCKERFILE = path.join(ROOT, 'Dockerfile')
const COMPOSE_FILE = path.join(ROOT, 'docker-compose.yaml')
const ENTRYPOINT = path.join(ROOT, 'scripts/container-entrypoint.sh')
const PYPROJECT = path.join(ROOT, 'pyproject.toml')

/**
 * The environment the entrypoint runs with: the ambient one without any
 * `COWORKER_*` setting. A release image, a Dev Container or a shell may carry
 * settings such as `COWORKER_BUNDLED_REPOSITORY_URL`, and the script would then
 * take the path they select instead of the one under test.
 */
function entrypointEnv(settings: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith('COWORKER_')) env[name] = value
  }
  return { ...env, ...settings }
}

const tmpDirs: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true })
  }
})

/**
 * Builds a matcher for workspace manifests copied before `pnpm install`,
 * supporting both explicit `COPY <manifest> <dir>/` lines and BuildKit's
 * `COPY --parents <globs...> ./` directive.
 */
function dockerfileManifestMatcher(
  dockerfile: string,
  file: string,
): (manifest: string) => boolean {
  const normalized = dockerfile.replaceAll('\r\n', '\n')
  const parentsPatterns: RegExp[] = []

  for (const match of normalized.matchAll(/^COPY\s+--parents\s+(.+)\s+\.\/?$/gm)) {
    const sources = match[1]!.trim().split(/\s+/)
    for (const pattern of sources) {
      const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]+')
      parentsPatterns.push(new RegExp(`^${escaped}$`))
    }
  }

  if (parentsPatterns.length > 0) {
    // COPY --parents stabilized in docker/dockerfile:1.20; parser directives
    // only take effect on the very first line of a Dockerfile.
    expect(
      normalized,
      `${file} must declare >= docker/dockerfile:1.20 on line 1 for COPY --parents`,
    ).toMatch(
      /^# syntax=docker\/dockerfile:1\.(?:[2-9]\d|\d{3,})(?:\.\d+)?(?:@sha256:[0-9a-f]{64})?\n/,
    )
  }

  return (manifest: string) =>
    normalized.includes(`COPY ${manifest} ${path.dirname(manifest)}/`) ||
    parentsPatterns.some((re) => re.test(manifest))
}

describe('Container image & compose definitions', () => {
  it('runs an init process for Coworker to reap orphaned children', () => {
    const compose = YAML.parse(readFileSync(COMPOSE_FILE, 'utf8')) as {
      services?: { coworker?: { init?: boolean } }
    }

    expect(compose.services?.coworker?.init).toBe(true)
  })

  it('copies every workspace manifest and fingerprints plugins/ for container rebuilds', () => {
    const workspaceManifests = [
      ...readdirSync(path.join(ROOT, 'packages'), { withFileTypes: true })
        .filter(
          (e) => e.isDirectory() && existsSync(path.join(ROOT, 'packages', e.name, 'package.json')),
        )
        .map((e) => `packages/${e.name}/package.json`),
      ...readdirSync(path.join(ROOT, 'plugins'), { withFileTypes: true })
        .filter(
          (e) => e.isDirectory() && existsSync(path.join(ROOT, 'plugins', e.name, 'package.json')),
        )
        .map((e) => `plugins/${e.name}/package.json`),
    ]
    expect(workspaceManifests.length).toBeGreaterThan(0)

    for (const file of ['Dockerfile', '.devcontainer/Dockerfile']) {
      const dockerfile = readFileSync(path.join(ROOT, file), 'utf8')
      const matchesManifest = dockerfileManifestMatcher(dockerfile, file)
      const missing = workspaceManifests.filter((manifest) => !matchesManifest(manifest))
      expect(missing, `${file} is missing COPY coverage for`).toEqual([])

      const copyIndex = dockerfile.indexOf('COPY --parents ')
      const installIndex = dockerfile.search(/pnpm\b.*install --frozen-lockfile/)
      expect(
        copyIndex,
        `${file} should copy workspace manifests with COPY --parents`,
      ).toBeGreaterThan(-1)
      expect(installIndex, `${file} should run frozen pnpm install`).toBeGreaterThan(copyIndex)
    }

    // The entrypoint fingerprints the whole TS source tree: a container-managed
    // checkout that only changes `plugins/*` must still trigger one rebuild, and
    // missing optional files must not abort fingerprinting of later paths.
    const entrypoint = readFileSync(ENTRYPOINT, 'utf8').replaceAll('\r\n', '\n')
    const fingerprint = (entrypoint.match(/ts_source_state\(\) \{([\s\S]*?)\n\}/)?.[1] ?? '')
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n')
    expect(fingerprint).toContain('ls-tree HEAD --')
    expect(fingerprint).not.toContain('rev-parse HEAD:')
    for (const tree of ['packages', 'plugins', 'pnpm-workspace.yaml', 'tsconfig.base.json']) {
      expect(fingerprint, `ts_source_state tracks ${tree}`).toContain(tree)
    }
  })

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
    expect(dockerfile).toContain('pnpm run browser:install --with-deps chromium')
    expect(dockerfile).toContain('pnpm run build')
    expect(dockerfile).toContain(
      'CMD ["node", "--enable-source-maps", "/app/packages/server/dist/cli.js"]',
    )
    expect(dockerfile).toContain('FROM base AS lite-offline')
    expect(dockerfile).toContain('MEMORY_DEFAULT_BACKEND=file')
    expect(dockerfile).not.toContain('CMD ["uv", "run", "coworker"]')
    // The build must stay reproducible: uv is pinned by digest, not by a moving tag.
    expect(dockerfile).not.toContain('astral-sh/uv:latest')
    expect(dockerfile).toMatch(/astral-sh\/uv:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}/)
    expect(dockerfile).toContain('COWORKER_EMBED_PYTHON=/opt/venv/bin/python')

    expect(pyproject).toContain('package = false')
    expect(pyproject).toContain('dependencies = []')
    // The start-up repair of the memory index is verified against Chroma 1.5, whose
    // collections report their vector dimension.
    expect(pyproject).toContain('chromadb>=1.5')
    expect(pyproject).not.toContain('chromadb>=0.')

    expect(compose).toContain('- "${COWORKER_WORKSPACE_SOURCE:-.}:/app"')
    expect(compose).toContain('\n  coworker-workspace:\n')
  })

  it('installs the Linux native optional packages the Compose image runs on', () => {
    // docker-compose.yaml bind-mounts the checkout into a Linux image, so an
    // install on macOS or Windows has to carry the Linux `sharp` binary too.
    const workspace = YAML.parse(readFileSync(path.join(ROOT, 'pnpm-workspace.yaml'), 'utf8')) as {
      supportedArchitectures?: { os?: string[]; cpu?: string[] }
    }

    expect(workspace.supportedArchitectures?.os).toEqual(
      expect.arrayContaining(['current', 'linux']),
    )
    expect(workspace.supportedArchitectures?.cpu).toEqual(
      expect.arrayContaining(['current', 'x64']),
    )
  })

  it('runs the image entrypoint from outside the workspace volume', () => {
    const dockerfile = readFileSync(DOCKERFILE, 'utf8')

    // /app is the workspace volume. After an in-place upgrade it still holds the
    // previous release's script, which cannot know that this image needs a
    // rebuild before its runtime exists.
    expect(dockerfile).not.toContain('ENTRYPOINT ["/app/')
    expect(dockerfile).toContain(
      'COPY --chmod=0755 scripts/container-entrypoint.sh /usr/local/bin/coworker-container-entrypoint',
    )
    expect(dockerfile).toContain('ENTRYPOINT ["/usr/local/bin/coworker-container-entrypoint"]')
  })

  it('keeps the pnpm store out of the workspace the entrypoint rebuilds in', () => {
    const dockerfile = readFileSync(DOCKERFILE, 'utf8')

    // On a volume, pnpm otherwise creates an empty `.pnpm-store` inside the
    // Agent's Git workspace and downloads every package again to fill it.
    const storeEnvIndex = dockerfile.indexOf(
      'ENV npm_config_store_dir=/root/.local/share/pnpm/store',
    )
    const installIndex = dockerfile.indexOf('pnpm install --frozen-lockfile')
    expect(storeEnvIndex).toBeGreaterThan(-1)
    expect(installIndex).toBeGreaterThan(storeEnvIndex)

    // The Dev Container's remote user installs into a bind-mounted workspace
    // and has to reach the store the image warmed.
    const devcontainer = readFileSync(path.join(ROOT, '.devcontainer', 'Dockerfile'), 'utf8')
    expect(devcontainer).toContain('npm_config_store_dir=/opt/pnpm-store')
    for (const dir of ['/opt/venv', '/opt/ms-playwright', '/opt/pnpm-store']) {
      expect(devcontainer, `.devcontainer/Dockerfile should chown ${dir} to vscode`).toMatch(
        new RegExp(`chown -R vscode:vscode[^\\n]*${dir.replaceAll('/', '\\/')}`),
      )
    }
  })

  it('keeps the uv cache in a BuildKit cache mount', () => {
    for (const file of ['Dockerfile', '.devcontainer/Dockerfile']) {
      const dockerfile = readFileSync(path.join(ROOT, file), 'utf8')

      // One failed wheel download must not discard the whole Python stack.
      expect(dockerfile, file).toContain(
        'RUN --mount=type=cache,id=coworker-uv,target=/root/.cache/uv',
      )
      expect(dockerfile, file).toContain('UV_LINK_MODE=copy')
    }
  })

  it('isolates Python deps, cloudflared, and the embedding model from TS build layers', () => {
    const dockerfile = readFileSync(DOCKERFILE, 'utf8').replaceAll('\r\n', '\n')

    expect(dockerfile).toContain('FROM python:3.14-bookworm AS cloudflared')
    expect(dockerfile).toContain('FROM python:3.14-bookworm AS python-deps')
    expect(dockerfile).toContain('FROM python-deps AS embedder-model')
    expect(dockerfile).toContain(
      'COPY --link --from=embedder-model /opt/huggingface /opt/huggingface',
    )

    const baseStage = dockerfile.slice(
      dockerfile.indexOf('FROM python:3.14-bookworm AS base'),
      dockerfile.indexOf('FROM base AS with-embedder'),
    )
    const pnpmInstallIndex = baseStage.indexOf('pnpm install --frozen-lockfile')
    const pnpmBuildIndex = baseStage.indexOf('RUN pnpm run build')
    expect(pnpmInstallIndex).toBeGreaterThan(-1)
    expect(pnpmBuildIndex).toBeGreaterThan(pnpmInstallIndex)

    // Editing tsconfig.base.json must not invalidate pnpm install or Chromium.
    expect(baseStage.slice(0, pnpmInstallIndex)).not.toContain('tsconfig.base.json')

    // Independent binary/Python stages and repository URL/ref metadata attach
    // after `pnpm run build` so they never bust Node, Chromium, or TS build layers.
    for (const marker of [
      'COPY --link --from=cloudflared /usr/local/bin/cloudflared /usr/local/bin/cloudflared',
      'COPY --link --from=python-deps /usr/local/bin/uv /usr/local/bin/uv',
      'COPY --link --from=python-deps /opt/venv /opt/venv',
      'COWORKER_BUNDLED_REPOSITORY_URL=${COWORKER_BUNDLE_REPOSITORY_URL}',
      'COWORKER_BUNDLED_REPOSITORY_REF=${COWORKER_BUNDLE_REPOSITORY_REF}',
    ]) {
      expect(baseStage.indexOf(marker), `${marker} should follow pnpm run build`).toBeGreaterThan(
        pnpmBuildIndex,
      )
    }

    // Playwright's `--with-deps` runs `apt-get update`; clean apt lists in the same layer.
    for (const file of ['Dockerfile', '.devcontainer/Dockerfile']) {
      const content = readFileSync(path.join(ROOT, file), 'utf8').replaceAll('\r\n', '\n')
      expect(content, `${file} should clean apt lists after browser:install`).toMatch(
        /pnpm run browser:install --with-deps chromium \\\n\s+&& rm -rf \/var\/lib\/apt\/lists\/\*/,
      )
    }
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

describe('Chromium installer', () => {
  const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8')

  it('is a root script, because pnpm links the Playwright CLI into the package that declares it', () => {
    const root = JSON.parse(read('package.json')) as { scripts: Record<string, string> }
    const browserPlugin = JSON.parse(
      read(path.join('plugins', 'tool-browser', 'package.json')),
    ) as {
      dependencies?: Record<string, string>
      optionalDependencies?: Record<string, string>
    }
    // `pnpm exec playwright` at the root finds nothing. Playwright stays an
    // optional dependency so a headless install can skip the browser runtime.
    expect(browserPlugin.optionalDependencies?.['playwright']).toBeTruthy()
    expect(browserPlugin.dependencies?.['playwright']).toBeUndefined()
    expect(root.scripts['browser:install']).toBe(
      'pnpm --filter @coworker/plugin-tool-browser exec playwright install',
    )
    // CI, both images and the guides go through the script.
    for (const file of ['.github/workflows/ci.yml', 'Dockerfile', '.devcontainer/Dockerfile']) {
      expect(read(file), file).toContain('pnpm run browser:install --with-deps chromium')
      expect(read(file), file).not.toContain('pnpm exec playwright')
    }
    const devcontainer = read('.devcontainer/Dockerfile')
    expect(
      dockerfileManifestMatcher(
        devcontainer,
        '.devcontainer/Dockerfile',
      )('plugins/tool-browser/package.json'),
    ).toBe(true)
    expect(devcontainer).toContain(
      'pnpm --filter @coworker/plugin-tool-browser install --frozen-lockfile',
    )
    for (const file of ['CONTRIBUTING.md', 'CONTRIBUTING.en.md', 'README.md', 'README.en.md']) {
      const text = read(file)
      expect(text, file).toContain('pnpm run browser:install chromium')
      expect(text, file).not.toContain('pnpm exec playwright')
    }
  })

  it('forwards its flags to the installer and reaches the Playwright CLI', () => {
    // A dry run prints what would be downloaded, so this needs no network.
    const run = (args: string[]) =>
      spawnSync('pnpm', ['run', 'browser:install', ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        shell: process.platform === 'win32',
        timeout: 60_000,
      })
    for (const args of [
      ['--dry-run', 'chromium'],
      ['--with-deps', '--dry-run', 'chromium'],
    ]) {
      const result = run(args)
      expect(result.status, result.stderr || String(result.error)).toBe(0)
      expect(result.stdout, args.join(' ')).toContain('chromium')
      expect(result.stdout, args.join(' ')).not.toContain('Invalid installation targets')
    }
  }, 120_000)
})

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
        env: entrypointEnv({
          COWORKER_WORKSPACE_PATH: workspace,
          COWORKER_STATE_PATH: state,
          COWORKER_TEST_OUTPUT: output,
          COWORKER_REPOSITORY_BUNDLE: bundle,
          COWORKER_IMAGE_REVISION_FILE: revFile,
        }),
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

  it('rebuilds the TypeScript runtime of a managed workspace when its source changes', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-ctr-build-'))
    tmpDirs.push(tmp)

    // A source repository with two revisions and the TypeScript package layout.
    const repo = path.join(tmp, 'repo')
    const write = (rel: string, text: string) => {
      mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true })
      writeFileSync(path.join(repo, rel), text, 'utf8')
    }
    mkdirSync(repo)
    git(repo, 'init', '--initial-branch=main')
    git(repo, 'config', 'user.name', 'Container Test')
    git(repo, 'config', 'user.email', 'container-test@example.com')
    git(repo, 'config', 'core.autocrlf', 'false')
    write('package.json', '{"name":"@coworker/workspace"}\n')
    write('pnpm-lock.yaml', 'lockfileVersion: 9\n')
    write('.gitignore', '/data\nnode_modules/\ndist/\n')
    write('packages/server/src/cli.ts', 'v1\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-m', 'first')
    const first = git(repo, 'rev-parse', 'HEAD')
    write('packages/server/src/cli.ts', 'v2\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-m', 'second')
    const second = git(repo, 'rev-parse', 'HEAD')
    write('plugins/im/src/index.ts', 'v1\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-m', 'third')
    const third = git(repo, 'rev-parse', 'HEAD')
    const bundle = path.join(tmp, 'repository.bundle')
    git(repo, 'bundle', 'create', bundle, '--all')
    const branchFile = path.join(tmp, 'repository.branch')
    writeFileSync(branchFile, 'main\n', 'utf8')
    const revisionFile = path.join(tmp, 'repository.revision')
    writeFileSync(revisionFile, first + '\n', 'utf8')

    // A stub pnpm records invocations and produces the compiled entry point.
    const stubDir = path.join(tmp, 'stub')
    mkdirSync(stubDir)
    const pnpmLog = path.join(tmp, 'pnpm.log')
    writeFileSync(
      path.join(stubDir, 'pnpm'),
      [
        '#!/bin/sh',
        'echo "pnpm $*" >> "$STUB_PNPM_LOG"',
        'case "$*" in',
        '  *install*) mkdir -p node_modules ;;',
        '  *build*) mkdir -p packages/server/dist && echo built > packages/server/dist/cli.js ;;',
        'esac',
        '',
      ].join('\n'),
      'utf8',
    )
    chmodSync(path.join(stubDir, 'pnpm'), 0o755)

    // A named volume as a release image seeds it: the tree of the first
    // revision plus the build output the image produced for it.
    const workspace = path.join(tmp, 'workspace')
    const state = path.join(tmp, 'state')
    mkdirSync(workspace)
    mkdirSync(state)
    execFileSync(
      'git',
      [
        '--git-dir=' + path.join(repo, '.git'),
        '--work-tree=' + workspace,
        'checkout',
        first,
        '--',
        '.',
      ],
      { stdio: 'ignore' },
    )
    writeFileSync(path.join(workspace, '.coworker-image-workspace'), first + '\n', 'utf8')
    mkdirSync(path.join(workspace, 'node_modules'))
    mkdirSync(path.join(workspace, 'packages/server/dist'), { recursive: true })
    writeFileSync(path.join(workspace, 'packages/server/dist/cli.js'), 'built\n', 'utf8')

    // The ambient environment of an image built for another repository. The
    // entrypoint must not see it: only the settings passed below reach it.
    vi.stubEnv('COWORKER_BUNDLED_REPOSITORY_URL', 'https://example.invalid/CoWorker.git')

    const run = () =>
      spawnSync(ENTRYPOINT, ['/bin/sh', '-c', 'true'], {
        encoding: 'utf8',
        env: entrypointEnv({
          PATH: stubDir + path.delimiter + (process.env['PATH'] ?? ''),
          STUB_PNPM_LOG: pnpmLog,
          // The workspace is no repository yet, so Git is configured through the
          // environment of every command the entrypoint runs: line endings must
          // not make a fast-forwarded tree look modified.
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'core.autocrlf',
          GIT_CONFIG_VALUE_0: 'false',
          COWORKER_WORKSPACE_PATH: workspace,
          COWORKER_STATE_PATH: state,
          COWORKER_BUNDLED_REPOSITORY_PATH: bundle,
          COWORKER_IMAGE_REVISION_FILE: revisionFile,
          COWORKER_IMAGE_BRANCH_FILE: branchFile,
        }),
      })
    const builds = () =>
      existsSync(pnpmLog)
        ? readFileSync(pnpmLog, 'utf8')
            .split('\n')
            .filter((line) => line.includes('run build')).length
        : 0

    // The image already built exactly this tree: nothing to do.
    const seeded = run()
    expect(seeded.status, seeded.stderr).toBe(0)
    expect(builds()).toBe(0)
    expect(existsSync(path.join(state, '.ts-build-stamp'))).toBe(true)

    // A newer image fast-forwards the workspace; the runtime is rebuilt once.
    writeFileSync(revisionFile, second + '\n', 'utf8')
    const upgraded = run()
    expect(upgraded.status, upgraded.stderr).toBe(0)
    expect(git(workspace, 'rev-parse', 'HEAD')).toBe(second)
    expect(builds()).toBe(1)

    // An unchanged restart does not build again.
    const restarted = run()
    expect(restarted.status, restarted.stderr).toBe(0)
    expect(builds()).toBe(1)

    // A revision that only touches `plugins/*` also triggers one rebuild.
    writeFileSync(revisionFile, third + '\n', 'utf8')
    const pluginUpgraded = run()
    expect(pluginUpgraded.status, pluginUpgraded.stderr).toBe(0)
    expect(git(workspace, 'rev-parse', 'HEAD')).toBe(third)
    expect(builds()).toBe(2)

    const pluginRestarted = run()
    expect(pluginRestarted.status, pluginRestarted.stderr).toBe(0)
    expect(builds()).toBe(2)
  })

  it('refuses to start a managed workspace whose TypeScript build fails', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-ctr-fail-'))
    tmpDirs.push(tmp)

    const repo = path.join(tmp, 'repo')
    mkdirSync(repo)
    git(repo, 'init', '--initial-branch=main')
    git(repo, 'config', 'user.name', 'Container Test')
    git(repo, 'config', 'user.email', 'container-test@example.com')
    writeFileSync(path.join(repo, 'package.json'), '{"name":"@coworker/workspace"}\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-m', 'initial')
    const bundle = path.join(tmp, 'repository.bundle')
    git(repo, 'bundle', 'create', bundle, '--all')
    const revisionFile = path.join(tmp, 'repository.revision')
    writeFileSync(revisionFile, git(repo, 'rev-parse', 'HEAD') + '\n', 'utf8')
    const branchFile = path.join(tmp, 'repository.branch')
    writeFileSync(branchFile, 'main\n', 'utf8')

    const stubDir = path.join(tmp, 'stub')
    mkdirSync(stubDir)
    writeFileSync(
      path.join(stubDir, 'pnpm'),
      '#!/bin/sh\necho "dependency failure" >&2\nexit 7\n',
      'utf8',
    )
    chmodSync(path.join(stubDir, 'pnpm'), 0o755)

    const workspace = path.join(tmp, 'workspace')
    const state = path.join(tmp, 'state')
    mkdirSync(workspace)
    mkdirSync(state)

    const res = spawnSync(ENTRYPOINT, ['/bin/sh', '-c', 'echo STARTED'], {
      encoding: 'utf8',
      env: entrypointEnv({
        PATH: stubDir + path.delimiter + (process.env['PATH'] ?? ''),
        COWORKER_WORKSPACE_PATH: workspace,
        COWORKER_STATE_PATH: state,
        COWORKER_BUNDLED_REPOSITORY_PATH: bundle,
        COWORKER_IMAGE_REVISION_FILE: revisionFile,
        COWORKER_IMAGE_BRANCH_FILE: branchFile,
      }),
    })
    expect(res.status).not.toBe(0)
    expect(res.stdout).not.toContain('STARTED')
    expect(res.stderr).toContain('TypeScript build failed')
    expect(existsSync(path.join(state, '.ts-build-stamp'))).toBe(false)
  })
})
