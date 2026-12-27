/**
 * `scripts/manage.mjs` is the installer entry point for the CoWorker IM DSH bundle.
 *
 * Two layers are covered here:
 *
 * 1. Fast, hermetic tests call the exported `main(argv, deps)` with injected pnpm/dsh
 *    runners, temporary repositories and temporary `DSH_HOME` directories. They never
 *    invoke the real `dsh` binary and never look at the developer's real `~/.dsh`.
 * 2. A real E2E smoke test spawns `manage.mjs` with an isolated `DSH_HOME` and a
 *    disposable copy of the plugin workspace whenever a tested DSH 0.3.x/0.4.x
 *    client is on PATH (skipped elsewhere, e.g. Linux CI without DSH). The checkout's
 *    real `dist/bundle` and `.artifacts/` are never moved or rewritten.
 *
 * The E2E smoke follows the measured DSH 0.3.x/0.4.x semantics the installer relies on:
 * same-version content is refreshed by adding a new content-hashed `.tgz` file name
 * (no remove in between), artifacts in `packages/dsh-plugin/.artifacts/` survive a
 * `dist/` clean, and uninstall keeps profile user data.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { findOnPath, runDsh, runPnpm } from '../../../scripts/lib/execTool.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const packageDir = path.resolve(here, '..')
const repoRoot = path.resolve(packageDir, '..', '..')
const manageScript = path.join(packageDir, 'scripts', 'manage.mjs')
const buildScript = path.join(packageDir, 'scripts', 'build.mjs')

interface ProjectManifest {
  name: string
  version: string
}

const manifest = JSON.parse(
  readFileSync(path.join(packageDir, 'package.json'), 'utf8'),
) as ProjectManifest
const PLUGIN_NAME = manifest.name

interface RunResultLike {
  code: number
  stdout?: string
  stderr?: string
}

interface RecordedCall {
  args: string[]
  options?: Record<string, unknown>
}

interface HarnessCalls {
  pnpm: RecordedCall[]
  dsh: RecordedCall[]
  order: string[]
  stdout: string
  stderr: string
}

interface ManageDeps {
  repoRoot?: string
  platform?: NodeJS.Platform
  arch?: string
  env?: Record<string, string | undefined>
  cwd?: string
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  runPnpm?: (args: string[], options?: Record<string, unknown>) => Promise<RunResultLike>
  runDsh?: (args: string[], options?: Record<string, unknown>) => Promise<RunResultLike>
}

interface ManageModule {
  main(argv: string[], deps?: ManageDeps): Promise<number>
}

const manage = (await import(/* @vite-ignore */ pathToFileURL(manageScript).href)) as ManageModule

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeTempDir(label: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), `coworker-manage-${label}-`)))
  tempDirs.push(dir)
  return dir
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function sha256OfFile(file: string): string {
  return sha256Hex(readFileSync(file))
}

/** A minimal directory that satisfies the bundle content guard in manage.mjs. */
function writeBundle(directory: string, marker = 'fixture'): void {
  mkdirSync(path.join(directory, 'dist'), { recursive: true })
  writeFileSync(
    path.join(directory, 'package.json'),
    `${JSON.stringify(
      {
        name: PLUGIN_NAME,
        version: manifest.version,
        private: true,
        type: 'module',
        dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } },
      },
      null,
      2,
    )}\n`,
  )
  writeFileSync(path.join(directory, 'cordis.patch.yml'), '- insert: []\n')
  writeFileSync(path.join(directory, 'dist', 'index.js'), `export const marker = '${marker}'\n`)
  writeFileSync(path.join(directory, 'dist', 'client.js'), `window.__marker = '${marker}'\n`)
}

/**
 * A throwaway repository shaped like this workspace: the real dsh-plugin manifest and
 * a valid `packages/dsh-plugin/dist/bundle`. All in-repo path guards are evaluated
 * against this root, so unit tests never mutate the real build output.
 */
function makeRepoFixture(): string {
  const repo = makeTempDir('repo')
  const pluginDir = path.join(repo, 'packages', 'dsh-plugin')
  mkdirSync(pluginDir, { recursive: true })
  writeFileSync(
    path.join(pluginDir, 'package.json'),
    readFileSync(path.join(packageDir, 'package.json')),
  )
  writeBundle(path.join(pluginDir, 'dist', 'bundle'))
  return repo
}

interface ProfileManifest {
  name?: string
  dependencies?: Record<string, string>
  dsh?: { profile?: { bundles?: string[] } }
}

function profilePackagePath(home: string, profile: string): string {
  return path.join(home, 'profiles', profile, 'package.json')
}

function seedProfile(home: string, profile: string, value: ProfileManifest): string {
  const file = profilePackagePath(home, profile)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
  return file
}

function readProfileAt(file: string): ProfileManifest {
  return JSON.parse(readFileSync(file, 'utf8')) as ProfileManifest
}

function readProfile(home: string, profile: string): ProfileManifest {
  return readProfileAt(profilePackagePath(home, profile))
}

interface HarnessOptions {
  repo?: string
  env?: Record<string, string | undefined>
  version?: string
  dsh?: (
    args: string[],
    context: { repo: string; dshHome: string },
  ) => RunResultLike | undefined | Promise<RunResultLike | undefined>
  pnpm?: (
    args: string[],
    context: { repo: string },
  ) => RunResultLike | undefined | Promise<RunResultLike | undefined>
}

interface Harness {
  repo: string
  dshHome: string
  env: Record<string, string | undefined>
  calls: HarnessCalls
  deps: ManageDeps
  run: (argv: string[]) => Promise<number>
}

function createHarness(options: HarnessOptions = {}): Harness {
  const repo = options.repo ?? makeRepoFixture()
  const defaultHome = path.join(repo, 'dsh-home')
  const env: Record<string, string | undefined> = { DSH_HOME: defaultHome, ...options.env }
  const dshHome = path.resolve(repo, env.DSH_HOME ?? defaultHome)
  const version = options.version ?? '0.3.0-rc.4'
  const calls: HarnessCalls = { pnpm: [], dsh: [], order: [], stdout: '', stderr: '' }

  const deps: ManageDeps = {
    repoRoot: repo,
    env,
    cwd: repo,
    stdout: (text) => {
      calls.stdout += text
    },
    stderr: (text) => {
      calls.stderr += text
    },
    runPnpm: async (args, runOptions) => {
      calls.pnpm.push({ args: [...args], options: runOptions })
      calls.order.push(`pnpm ${args.join(' ')}`)
      const custom = await options.pnpm?.(args, { repo })
      if (custom !== undefined) return custom
      return { code: 0, stdout: '', stderr: '' }
    },
    runDsh: async (args, runOptions) => {
      calls.dsh.push({ args: [...args], options: runOptions })
      calls.order.push(`dsh ${args.join(' ')}`)
      const custom = await options.dsh?.(args, { repo, dshHome })
      if (custom !== undefined) return custom
      if (args[0] === '--version') return { code: 0, stdout: `${version}\n`, stderr: '' }
      if (args.includes('ls')) {
        return {
          code: 0,
          stdout: JSON.stringify([{ name: 'dsh-profile-fixture', dependencies: {} }]),
          stderr: '',
        }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
  }

  return {
    repo,
    dshHome,
    env,
    calls,
    deps,
    run: (argv: string[]) => manage.main(argv, deps),
  }
}

function addCalls(h: Harness): RecordedCall[] {
  return h.calls.dsh.filter((call) => call.args.includes('add'))
}

function removeCalls(h: Harness): RecordedCall[] {
  return h.calls.dsh.filter((call) => call.args.includes('remove'))
}

function listInstallTempDirs(): string[] {
  return readdirSync(os.tmpdir()).filter((name) => name.startsWith('coworker-dsh-install-'))
}

describe('argument and profile validation', () => {
  it('requires an explicit --profile and suggests --profile web / --profile dev', async () => {
    const h = createHarness()
    const code = await h.run(['install'])
    expect(code).toBe(2)
    expect(h.calls.dsh).toHaveLength(0)
    expect(h.calls.pnpm).toHaveLength(0)
    expect(h.calls.stderr).toContain('--profile web')
    expect(h.calls.stderr).toContain('--profile dev')
    expect(existsSync(path.join(h.repo, 'packages', 'dsh-plugin', '.artifacts'))).toBe(false)
  })

  it('falls back to COWORKER_DSH_PROFILE and lets --profile win', async () => {
    const fromEnv = createHarness({ env: { COWORKER_DSH_PROFILE: 'env-profile' } })
    expect(await fromEnv.run(['install', '--dry-run'])).toBe(0)
    expect(fromEnv.calls.stdout).toContain('--profile env-profile')
    expect(fromEnv.calls.dsh.map((call) => call.args)).toEqual([['--version']])

    const overridden = createHarness({ env: { COWORKER_DSH_PROFILE: 'env-profile' } })
    expect(await overridden.run(['install', '--profile', 'cli-profile', '--dry-run'])).toBe(0)
    expect(overridden.calls.stdout).toContain('--profile cli-profile')
    expect(overridden.calls.stdout).not.toContain('env-profile')
  })

  it('rejects profile names outside the allowed pattern before running anything', async () => {
    const invalid = ['.hidden', '-leading', 'has space', 'a/b', 'name!', 'a'.repeat(65)]
    for (const profile of invalid) {
      const h = createHarness()
      const code = await h.run(['install', '--profile', profile, '--dry-run'])
      expect(code, profile).toBe(2)
      expect(h.calls.dsh, profile).toHaveLength(0)
      expect(h.calls.stderr, profile).toContain('Invalid profile name')
    }
    const boundary = createHarness()
    expect(await boundary.run(['install', '--profile', 'a'.repeat(64), '--dry-run'])).toBe(0)
  })

  it('rejects install options on uninstall with exit code 2', async () => {
    const cases: string[][] = [
      ['--no-build'],
      ['--artifact', 'some.tgz'],
      ['--artifact=some.tgz'],
      ['--allow-external-dir'],
    ]
    for (const extra of cases) {
      const h = createHarness()
      const code = await h.run(['uninstall', '--profile', 'dev', ...extra])
      expect(code, extra.join(' ')).toBe(2)
      expect(h.calls.dsh, extra.join(' ')).toHaveLength(0)
      expect(h.calls.stderr, extra.join(' ')).toContain('not accepted by uninstall')
    }
  })

  it('rejects missing subcommands, unknown flags, missing values and stray positionals', async () => {
    const cases: string[][] = [
      [],
      ['bogus'],
      ['install', '--profile', 'dev', '--bogus'],
      ['install', '--profile', 'dev', '--artifact'],
      ['install', '--profile', 'dev', '--profile'],
      ['uninstall', '--profile', 'dev', 'extra'],
      ['uninstall', '--profile', 'dev', '--unknown'],
    ]
    for (const argv of cases) {
      const h = createHarness()
      const code = await h.run(argv)
      expect(code, argv.join(' ')).toBe(2)
      expect(h.calls.dsh, argv.join(' ')).toHaveLength(0)
    }
  })

  it('ignores leading `--` tokens as forwarded by pnpm and accepts --profile=value', async () => {
    const h = createHarness()
    const code = await h.run(['--', 'install', '--', '--profile', 'dev', '--dry-run'])
    expect(code).toBe(0)
    expect(h.calls.stdout).toContain('--profile dev')
    expect(h.calls.dsh.map((call) => call.args)).toEqual([['--version']])

    const inline = createHarness()
    expect(await inline.run(['install', '--profile=dev', '--dry-run'])).toBe(0)
    expect(inline.calls.stdout).toContain('--profile dev')
  })

  it('prints help without touching dsh or requiring a profile', async () => {
    for (const argv of [['--help'], ['install', '--help'], ['uninstall', '-h']]) {
      const h = createHarness()
      expect(await h.run(argv)).toBe(0)
      expect(h.calls.dsh).toHaveLength(0)
      expect(h.calls.stdout).toContain('Usage:')
      expect(h.calls.stdout).toContain('--profile <name>')
      expect(h.calls.stdout).toContain('--dry-run')
    }
  })

  it('forwards --dsh-bin to dsh invocations', async () => {
    const install = createHarness()
    expect(
      await install.run(['install', '--profile', 'dev', '--dry-run', '--dsh-bin', 'tools/dsh']),
    ).toBe(0)
    expect(install.calls.dsh[0]?.options?.dshBin).toBe(path.join(install.repo, 'tools', 'dsh'))

    const uninstall = createHarness()
    seedProfile(uninstall.dshHome, 'dev', {
      name: 'dsh-profile-dev',
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    })
    expect(
      await uninstall.run(['uninstall', '--profile', 'dev', '--dry-run', '--dsh-bin', 'tools/dsh']),
    ).toBe(0)
    expect(uninstall.calls.dsh[0]?.options?.dshBin).toBe(path.join(uninstall.repo, 'tools', 'dsh'))
  })

  it('accepts a DSH 0.4.x client without the off-series warning', async () => {
    const h = createHarness({ version: '0.4.0-rc.1' })
    const code = await h.run(['install', '--profile', 'dev', '--dry-run'])
    expect(code).toBe(0)
    expect(h.calls.stderr).not.toContain('outside the tested')
    expect(h.calls.dsh.map((call) => call.args)).toEqual([['--version']])
  })

  it('warns outside the tested DSH 0.3.x/0.4.x range but still proceeds', async () => {
    const h = createHarness({ version: '0.5.0' })
    const code = await h.run(['install', '--profile', 'dev', '--dry-run'])
    expect(code).toBe(0)
    expect(h.calls.stderr).toContain('0.5.0')
    expect(h.calls.stderr).toContain('0.3.x/0.4.x')
    expect(h.calls.dsh.map((call) => call.args)).toEqual([['--version']])
  })

  it('fails with exit code 1 when dsh --version is unavailable or missing', async () => {
    const failing = createHarness({
      dsh: (args) =>
        args[0] === '--version' ? { code: 1, stdout: '', stderr: 'version boom' } : undefined,
    })
    expect(await failing.run(['install', '--profile', 'dev', '--dry-run'])).toBe(1)
    expect(failing.calls.stderr).toContain('version boom')
    expect(failing.calls.stderr).toContain('dsh --version')

    const missing = createHarness({
      dsh: (args) => {
        if (args[0] === '--version') {
          throw new Error('dsh executable not found on PATH; install DSH or pass --dsh-bin <path>')
        }
        return undefined
      },
    })
    expect(await missing.run(['install', '--profile', 'dev'])).toBe(1)
    expect(missing.calls.stderr).toContain('Cannot run dsh')
    expect(missing.calls.pnpm).toHaveLength(0)
    expect(missing.calls.dsh.filter((call) => call.args[0] === 'plugin')).toHaveLength(0)
  })
})

describe('directory target guards (realpath containment)', () => {
  it('refuses the repository root even with --allow-external-dir', async () => {
    const h = createHarness()
    for (const extra of [[], ['--allow-external-dir']]) {
      const code = await h.run([
        'install',
        '--profile',
        'dev',
        '--artifact',
        h.repo,
        '--dry-run',
        ...extra,
      ])
      expect(code).toBe(2)
      expect(h.calls.stderr).toContain('only packages/dsh-plugin/dist/bundle')
      expect(addCalls(h)).toHaveLength(0)
    }
  })

  it('refuses the dsh-plugin source root and non-bundle directories inside the repo', async () => {
    const h = createHarness()
    const pluginDir = path.join(h.repo, 'packages', 'dsh-plugin')
    for (const target of [pluginDir, path.join(pluginDir, 'dist'), path.join(pluginDir, 'src')]) {
      mkdirSync(target, { recursive: true })
      const code = await h.run(['install', '--profile', 'dev', '--artifact', target, '--dry-run'])
      expect(code, target).toBe(2)
      expect(h.calls.stderr).toContain('only packages/dsh-plugin/dist/bundle')
    }
    expect(addCalls(h)).toHaveLength(0)
  })

  it('requires --allow-external-dir for an external bundle directory', async () => {
    const external = path.join(makeTempDir('external'), 'bundle')
    writeBundle(external)
    const h = createHarness()
    const code = await h.run(['install', '--profile', 'dev', '--artifact', external, '--dry-run'])
    expect(code).toBe(2)
    expect(h.calls.stderr).toContain('--allow-external-dir')
    expect(addCalls(h)).toHaveLength(0)
    expect(existsSync(path.join(h.repo, 'packages', 'dsh-plugin', '.artifacts'))).toBe(false)
  })

  it('refuses external directories containing src/ or .git even when allowed', async () => {
    for (const forbidden of ['src', '.git']) {
      const external = path.join(makeTempDir('external'), 'bundle')
      writeBundle(external)
      if (forbidden === 'src') {
        mkdirSync(path.join(external, 'src'))
        writeFileSync(path.join(external, 'src', 'index.ts'), 'export {}\n')
      } else {
        mkdirSync(path.join(external, '.git'))
      }
      const h = createHarness()
      const code = await h.run([
        'install',
        '--profile',
        'dev',
        '--artifact',
        external,
        '--allow-external-dir',
        '--dry-run',
      ])
      expect(code, forbidden).toBe(2)
      expect(h.calls.stderr).toContain('.git or src/')
      // Rejected before the external-directory risk warning is printed.
      expect(h.calls.stderr).not.toContain('link:')
      expect(addCalls(h)).toHaveLength(0)
    }
  })

  it('refuses a bundle directory missing package.json, dist/index.js or dist/client.js', async () => {
    const external = path.join(makeTempDir('external'), 'bundle')
    writeBundle(external)
    rmSync(path.join(external, 'dist', 'client.js'))
    const h = createHarness()
    const code = await h.run([
      'install',
      '--profile',
      'dev',
      '--artifact',
      external,
      '--allow-external-dir',
      '--dry-run',
    ])
    expect(code).toBe(2)
    expect(h.calls.stderr).toMatch(/missing .*client\.js/)
    expect(h.calls.stderr).not.toContain('link:')
    expect(addCalls(h)).toHaveLength(0)
  })

  it('warns about the Windows link: risk and plans a direct add for an allowed external dir (dry-run)', async () => {
    const externalDir = path.join(makeTempDir('external'), 'bundle')
    writeBundle(externalDir)
    const external = realpathSync(externalDir)
    const h = createHarness()
    const code = await h.run([
      'install',
      '--profile',
      'dev',
      '--artifact',
      external,
      '--allow-external-dir',
      '--dry-run',
    ])
    expect(code).toBe(0)
    expect(h.calls.stdout).toContain('[dry-run]')
    expect(h.calls.stdout).toContain(`Target: ${external} (external-dir-link)`)
    expect(h.calls.stdout).toContain(`Would run: dsh plugin --profile dev add ${external}`)
    expect(h.calls.stderr).toContain('link:')
    expect(h.calls.stderr).toContain('Windows')
    expect(h.calls.stderr).toMatch(/clear/)
    expect(h.calls.dsh.map((call) => call.args)).toEqual([['--version']])
    expect(existsSync(path.join(h.repo, 'packages', 'dsh-plugin', '.artifacts'))).toBe(false)
  })

  it('installs an allowed external directory via a direct link: add without copying to .artifacts/', async () => {
    const externalDir = path.join(makeTempDir('external'), 'bundle')
    writeBundle(externalDir)
    const external = realpathSync(externalDir)
    const h = createHarness()
    const code = await h.run([
      'install',
      '--profile',
      'dev',
      '--artifact',
      external,
      '--allow-external-dir',
    ])
    expect(code).toBe(0)
    expect(addCalls(h).map((call) => call.args)).toEqual([
      ['plugin', '--profile', 'dev', 'add', external],
    ])
    expect(h.calls.stdout).toContain('external-dir-link')
    expect(h.calls.stderr).toContain('Windows')
    expect(existsSync(path.join(h.repo, 'packages', 'dsh-plugin', '.artifacts'))).toBe(false)
  })

  it('accepts only dist/bundle inside the repo, via --no-build or --artifact', async () => {
    const h = createHarness()
    const bundle = path.join(h.repo, 'packages', 'dsh-plugin', 'dist', 'bundle')

    const dryRun = await h.run(['install', '--profile', 'dev', '--no-build', '--dry-run'])
    expect(dryRun).toBe(0)
    expect(h.calls.stdout).toContain(`Target: ${bundle} (dev-link)`)
    expect(h.calls.stdout).toContain(`Would run: dsh plugin --profile dev add ${bundle}`)
    expect(addCalls(h)).toHaveLength(0)

    const real = await h.run(['install', '--profile', 'dev', '--no-build'])
    expect(real).toBe(0)
    expect(addCalls(h).map((call) => call.args)).toEqual([
      ['plugin', '--profile', 'dev', 'add', bundle],
    ])
    expect(h.calls.stdout).toContain('dev-link')
    expect(h.calls.stdout).toContain(`Installed ${PLUGIN_NAME} into DSH profile "dev"`)
    expect(h.calls.stdout).toContain('Reload the DSH profile')
  })

  it('refuses an in-repo dist/bundle that contains src/', async () => {
    const h = createHarness()
    mkdirSync(path.join(h.repo, 'packages', 'dsh-plugin', 'dist', 'bundle', 'src'))
    const code = await h.run(['install', '--profile', 'dev', '--no-build', '--dry-run'])
    expect(code).toBe(2)
    expect(h.calls.stderr).toContain('.git or src/')
  })

  it('accepts a case-variant in-repo bundle path on Windows', async () => {
    if (process.platform !== 'win32') return
    const h = createHarness()
    const upper = path.join(h.repo, 'packages', 'dsh-plugin', 'dist', 'bundle').toUpperCase()
    const code = await h.run([
      'install',
      '--profile',
      'dev',
      '--artifact',
      upper,
      '--no-build',
      '--dry-run',
    ])
    expect(code).toBe(0)
    expect(h.calls.stdout).toContain('dev-link')
  })

  it('rejects missing paths and non-.tgz regular files with exit code 2', async () => {
    const h = createHarness()
    const missing = await h.run([
      'install',
      '--profile',
      'dev',
      '--artifact',
      path.join(h.repo, 'missing.tgz'),
      '--dry-run',
    ])
    expect(missing).toBe(2)
    expect(h.calls.stderr).toContain('does not exist')

    const file = path.join(makeTempDir('file'), 'artifact.zip')
    writeFileSync(file, 'not a tarball')
    const wrongExtension = await h.run([
      'install',
      '--profile',
      'dev',
      '--artifact',
      file,
      '--dry-run',
    ])
    expect(wrongExtension).toBe(2)
    expect(h.calls.stderr).toContain('.tgz')
    expect(addCalls(h)).toHaveLength(0)
  })

  it('fails --no-build with exit code 2 when dist/bundle does not exist', async () => {
    const repo = makeRepoFixture()
    rmSync(path.join(repo, 'packages', 'dsh-plugin', 'dist', 'bundle'), {
      recursive: true,
      force: true,
    })
    const h = createHarness({ repo })
    for (const argv of [
      ['install', '--profile', 'dev', '--no-build', '--dry-run'],
      ['install', '--profile', 'dev', '--no-build'],
    ]) {
      const code = await h.run(argv)
      expect(code).toBe(2)
      expect(h.calls.stderr).toContain('dev bundle does not exist')
      expect(h.calls.stderr).toContain('--no-build')
    }
    expect(addCalls(h)).toHaveLength(0)
  })
})

describe('artifact .tgz staging and content-hash refresh', () => {
  function artifactSetup(content = 'fake-tgz-bytes') {
    const repo = makeRepoFixture()
    const artifactsDir = path.join(repo, 'packages', 'dsh-plugin', '.artifacts')
    const source = path.join(makeTempDir('artifact'), 'coworker-im-custom.tgz')
    writeFileSync(source, content)
    const sha256 = sha256OfFile(source)
    const sha8 = sha256.slice(0, 8)
    const staged = path.join(artifactsDir, `coworker-im-custom-${sha8}.tgz`)
    return { repo, artifactsDir, source, sha256, sha8, staged }
  }

  it('stages an external .tgz under its content hash and always runs add', async () => {
    const { repo, artifactsDir, source, sha256, staged } = artifactSetup()
    const h = createHarness({ repo })
    const code = await h.run(['install', '--profile', 'dev', '--artifact', source])
    expect(code).toBe(0)
    expect(existsSync(staged)).toBe(true)
    expect(readFileSync(staged)).toEqual(readFileSync(source))
    expect(sha256OfFile(staged)).toBe(sha256)
    expect(addCalls(h).map((call) => call.args)).toEqual([
      ['plugin', '--profile', 'dev', 'add', `${PLUGIN_NAME}@file:${staged}`],
    ])
    expect(h.calls.stdout).toContain('artifact-tgz')
    expect(h.calls.stdout).toContain(PLUGIN_NAME)
    expect(h.calls.stdout).toContain('"dev"')
    expect(h.calls.stdout).toContain(source)
    expect(h.calls.stdout).toContain(staged)
    expect(h.calls.stdout).toContain('Reload the DSH profile')
    expect(readdirSync(artifactsDir).filter((name) => name.startsWith('.tmp-'))).toEqual([])
    expect(removeCalls(h)).toHaveLength(0)
  })

  it('replaces a corrupt staged copy after verifying its sha256, then adds it', async () => {
    const { repo, artifactsDir, source, sha256, staged } = artifactSetup('fresh-valid-bytes')
    mkdirSync(artifactsDir, { recursive: true })
    writeFileSync(staged, 'interrupted-partial-file')
    expect(sha256OfFile(staged)).not.toBe(sha256)

    const h = createHarness({ repo })
    const code = await h.run(['install', '--profile', 'dev', '--artifact', source])
    expect(code).toBe(0)
    expect(sha256OfFile(staged)).toBe(sha256)
    expect(readFileSync(staged)).toEqual(readFileSync(source))
    expect(addCalls(h).map((call) => call.args)).toEqual([
      ['plugin', '--profile', 'dev', 'add', `${PLUGIN_NAME}@file:${staged}`],
    ])
    expect(readdirSync(artifactsDir).filter((name) => name.startsWith('.tmp-'))).toEqual([])
  })

  it('reuses a valid staged copy but still runs add (never skips the install step)', async () => {
    const { repo, artifactsDir, source, staged } = artifactSetup('same-valid-bytes')
    mkdirSync(artifactsDir, { recursive: true })
    writeFileSync(staged, readFileSync(source))
    const before = readFileSync(staged)
    const h = createHarness({ repo })
    const code = await h.run(['install', '--profile', 'dev', '--artifact', source])
    expect(code).toBe(0)
    expect(readFileSync(staged)).toEqual(before)
    expect(addCalls(h).map((call) => call.args)).toEqual([
      ['plugin', '--profile', 'dev', 'add', `${PLUGIN_NAME}@file:${staged}`],
    ])
    expect(readdirSync(artifactsDir)).toEqual([path.basename(staged)])
  })

  it('uses a content-hashed artifact already in .artifacts/ directly, without a second copy', async () => {
    const repo = makeRepoFixture()
    const artifactsDir = path.join(repo, 'packages', 'dsh-plugin', '.artifacts')
    mkdirSync(artifactsDir, { recursive: true })
    const content = Buffer.from('already-hashed-artifact')
    const sha8 = sha256Hex(content).slice(0, 8)
    const source = path.join(
      artifactsDir,
      `coworker-im-${manifest.version}-${sha8}-${process.platform}-${process.arch}.tgz`,
    )
    writeFileSync(source, content)
    const h = createHarness({ repo })
    const code = await h.run(['install', '--profile', 'dev', '--artifact', source])
    expect(code).toBe(0)
    expect(readdirSync(artifactsDir)).toEqual([path.basename(source)])
    expect(addCalls(h).map((call) => call.args)).toEqual([
      ['plugin', '--profile', 'dev', 'add', `${PLUGIN_NAME}@file:${source}`],
    ])
    expect(h.calls.stdout).toContain('artifact-tgz')
  })

  it('stages a non-hashed .tgz placed in .artifacts/ under `<base>-<sha8>.tgz`', async () => {
    const repo = makeRepoFixture()
    const artifactsDir = path.join(repo, 'packages', 'dsh-plugin', '.artifacts')
    mkdirSync(artifactsDir, { recursive: true })
    const content = Buffer.from('manually-copied-artifact')
    const sha8 = sha256Hex(content).slice(0, 8)
    const source = path.join(artifactsDir, 'manual.tgz')
    writeFileSync(source, content)
    const staged = path.join(artifactsDir, `manual-${sha8}.tgz`)
    const h = createHarness({ repo })
    const code = await h.run(['install', '--profile', 'dev', '--artifact', source])
    expect(code).toBe(0)
    expect(existsSync(staged)).toBe(true)
    expect(addCalls(h).map((call) => call.args)).toEqual([
      ['plugin', '--profile', 'dev', 'add', `${PLUGIN_NAME}@file:${staged}`],
    ])
    expect(readdirSync(artifactsDir).sort()).toEqual(['manual.tgz', path.basename(staged)].sort())
  })

  it('dry-run on a fresh .tgz prints the hash, planned staging path and add command without writing', async () => {
    const { repo, artifactsDir, source, sha256, staged } = artifactSetup()
    const tempBefore = listInstallTempDirs()
    const h = createHarness({ repo })
    const code = await h.run(['install', '--profile', 'dev', '--artifact', source, '--dry-run'])
    expect(code).toBe(0)
    expect(h.calls.stdout).toContain('[dry-run]')
    expect(h.calls.stdout).toContain(`sha256: ${sha256}`)
    expect(h.calls.stdout).toContain(`would atomically copy the artifact to: ${staged}`)
    expect(h.calls.stdout).toContain(
      `Would run: dsh plugin --profile dev add ${PLUGIN_NAME}@file:${staged}`,
    )
    expect(existsSync(artifactsDir)).toBe(false)
    expect(existsSync(staged)).toBe(false)
    expect(h.calls.dsh.map((call) => call.args)).toEqual([['--version']])
    expect(h.calls.pnpm).toHaveLength(0)
    expect(listInstallTempDirs()).toEqual(tempBefore)
  })

  it('dry-run reports a corrupt staged copy and leaves it untouched', async () => {
    const { repo, artifactsDir, source, staged } = artifactSetup('valid-source-for-dry-run')
    mkdirSync(artifactsDir, { recursive: true })
    writeFileSync(staged, 'corrupt-staged-copy')
    const h = createHarness({ repo })
    const code = await h.run(['install', '--profile', 'dev', '--artifact', source, '--dry-run'])
    expect(code).toBe(0)
    expect(h.calls.stdout).toContain('existing staged copy is corrupt')
    expect(h.calls.stdout).toContain(`would atomically replace it: ${staged}`)
    expect(readFileSync(staged, 'utf8')).toBe('corrupt-staged-copy')
    expect(readdirSync(artifactsDir)).toEqual([path.basename(staged)])
    expect(addCalls(h)).toHaveLength(0)
  })

  it('dry-run reports an existing matching staged copy as reusable and changes nothing', async () => {
    const { repo, artifactsDir, source, staged } = artifactSetup('reusable-source')
    mkdirSync(artifactsDir, { recursive: true })
    writeFileSync(staged, readFileSync(source))
    const h = createHarness({ repo })
    const code = await h.run(['install', '--profile', 'dev', '--artifact', source, '--dry-run'])
    expect(code).toBe(0)
    expect(h.calls.stdout).toContain('already exists with matching sha256')
    expect(h.calls.stdout).toContain(`would reuse it: ${staged}`)
    expect(addCalls(h)).toHaveLength(0)
    expect(readdirSync(artifactsDir)).toEqual([path.basename(staged)])
  })

  it('dry-run reports a content-hashed artifact in .artifacts/ as used directly', async () => {
    const repo = makeRepoFixture()
    const artifactsDir = path.join(repo, 'packages', 'dsh-plugin', '.artifacts')
    mkdirSync(artifactsDir, { recursive: true })
    const content = Buffer.from('hashed-dry-run')
    const sha8 = sha256Hex(content).slice(0, 8)
    const source = path.join(artifactsDir, `coworker-im-${manifest.version}-${sha8}-win32-x64.tgz`)
    writeFileSync(source, content)
    const h = createHarness({ repo })
    const code = await h.run(['install', '--profile', 'dev', '--artifact', source, '--dry-run'])
    expect(code).toBe(0)
    expect(h.calls.stdout).toContain('already a content-hashed artifact; would use it directly')
    expect(h.calls.stdout).toContain(
      `Would run: dsh plugin --profile dev add ${PLUGIN_NAME}@file:${source}`,
    )
    expect(addCalls(h)).toHaveLength(0)
    expect(readdirSync(artifactsDir)).toEqual([path.basename(source)])
  })
})

describe('install modes and strict --dry-run', () => {
  it('default dev install builds, then links dist/bundle', async () => {
    const h = createHarness()
    const code = await h.run(['install', '--profile', 'dev'])
    expect(code).toBe(0)
    expect(h.calls.pnpm.map((call) => call.args)).toEqual([
      ['--filter', PLUGIN_NAME, 'run', 'build'],
    ])
    expect(addCalls(h).map((call) => call.args)).toEqual([
      [
        'plugin',
        '--profile',
        'dev',
        'add',
        path.join(h.repo, 'packages', 'dsh-plugin', 'dist', 'bundle'),
      ],
    ])
    expect(removeCalls(h)).toHaveLength(0)
    expect(h.calls.stdout).toContain('dev-link')
    expect(h.calls.order).toEqual([
      'dsh --version',
      `pnpm --filter ${PLUGIN_NAME} run build`,
      `dsh plugin --profile dev add ${path.join(h.repo, 'packages', 'dsh-plugin', 'dist', 'bundle')}`,
    ])
    expect(existsSync(path.join(h.repo, 'packages', 'dsh-plugin', '.artifacts'))).toBe(false)
  })

  it('default dev --dry-run prints the build and add commands and runs only dsh --version', async () => {
    const h = createHarness()
    const tempBefore = listInstallTempDirs()
    const code = await h.run(['install', '--profile', 'dev', '--dry-run'])
    expect(code).toBe(0)
    expect(h.calls.stdout).toContain(`Would run: pnpm --filter ${PLUGIN_NAME} run build`)
    expect(h.calls.stdout).toContain(
      `Would run: dsh plugin --profile dev add ${path.join(h.repo, 'packages', 'dsh-plugin', 'dist', 'bundle')}`,
    )
    expect(h.calls.pnpm).toHaveLength(0)
    expect(h.calls.dsh.map((call) => call.args)).toEqual([['--version']])
    expect(existsSync(path.join(h.repo, 'packages', 'dsh-plugin', '.artifacts'))).toBe(false)
    expect(listInstallTempDirs()).toEqual(tempBefore)
  })

  it('--no-build skips pnpm and only runs add', async () => {
    const h = createHarness()
    const code = await h.run(['install', '--profile', 'dev', '--no-build'])
    expect(code).toBe(0)
    expect(h.calls.pnpm).toHaveLength(0)
    expect(h.calls.dsh.map((call) => call.args)).toEqual([
      ['--version'],
      [
        'plugin',
        '--profile',
        'dev',
        'add',
        path.join(h.repo, 'packages', 'dsh-plugin', 'dist', 'bundle'),
      ],
    ])
  })

  it('fails with exit code 1 when the dev build fails or dsh plugin add fails (no remove first)', async () => {
    const buildFailure = createHarness({
      pnpm: () => ({ code: 1, stdout: '', stderr: 'esbuild exploded' }),
    })
    expect(await buildFailure.run(['install', '--profile', 'dev'])).toBe(1)
    expect(buildFailure.calls.stderr).toContain('failed (exit 1)')
    expect(buildFailure.calls.stderr).toContain('run build')
    expect(addCalls(buildFailure)).toHaveLength(0)

    const addFailure = createHarness({
      dsh: (args) =>
        args.includes('add') ? { code: 1, stdout: '', stderr: 'pnpm add exploded' } : undefined,
    })
    expect(await addFailure.run(['install', '--profile', 'dev', '--no-build'])).toBe(1)
    expect(addFailure.calls.stderr).toContain('pnpm add exploded')
    expect(addFailure.calls.stderr).toContain('failed')
    expect(removeCalls(addFailure)).toHaveLength(0)
  })
})

describe('uninstall', () => {
  it('does nothing and never calls dsh when the profile is not initialized', async () => {
    const h = createHarness()
    const code = await h.run(['uninstall', '--profile', 'never-existed'])
    expect(code).toBe(0)
    expect(h.calls.dsh).toHaveLength(0)
    expect(h.calls.pnpm).toHaveLength(0)
    expect(h.calls.stdout).toContain('not initialized')
    expect(existsSync(path.join(h.dshHome, 'profiles'))).toBe(false)
  })

  it('reports [dry-run] no-op without calling dsh when the profile is not initialized', async () => {
    const h = createHarness()
    const code = await h.run(['uninstall', '--profile', 'never-existed', '--dry-run'])
    expect(code).toBe(0)
    expect(h.calls.dsh).toHaveLength(0)
    expect(h.calls.stdout).toContain('[dry-run] no-op')
    expect(existsSync(path.join(h.dshHome, 'profiles'))).toBe(false)
  })

  it('uses structured `ls --json` to find an existing profile with nothing installed', async () => {
    const h = createHarness()
    const pkgPath = seedProfile(h.dshHome, 'dev', {
      name: 'dsh-profile-dev',
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    })
    const before = readFileSync(pkgPath)
    const code = await h.run(['uninstall', '--profile', 'dev'])
    expect(code).toBe(0)
    expect(h.calls.dsh.map((call) => call.args)).toEqual([
      ['--version'],
      ['plugin', '--profile', 'dev', 'ls', '--depth', '0', '--json'],
    ])
    expect(removeCalls(h)).toHaveLength(0)
    expect(h.calls.stdout).toContain('not installed')
    expect(readFileSync(pkgPath).equals(before)).toBe(true)
  })

  it('removes an installed plugin, preserves user data and the rest of the profile, and is idempotent', async () => {
    const repo = makeRepoFixture()
    const dshHome = path.join(repo, 'dsh-home')
    const pkgPath = seedProfile(dshHome, 'dev', {
      name: 'dsh-profile-dev',
      dependencies: { [PLUGIN_NAME]: 'link:/tmp/fake-bundle' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', PLUGIN_NAME] } },
    })
    const dataFile = path.join(dshHome, 'profiles', 'dev', 'coworker-im', 'messages.sqlite')
    mkdirSync(path.dirname(dataFile), { recursive: true })
    writeFileSync(dataFile, 'local-chat-history')
    const h = createHarness({
      repo,
      dsh: (args) => {
        if (args.includes('ls')) {
          const current = readProfileAt(pkgPath)
          return {
            code: 0,
            stdout: JSON.stringify([
              { name: 'dsh-profile-dev', dependencies: current.dependencies ?? {} },
            ]),
            stderr: '',
          }
        }
        if (args.includes('remove')) {
          const current = readProfileAt(pkgPath)
          if (current.dependencies) delete current.dependencies[PLUGIN_NAME]
          if (current.dsh?.profile?.bundles) {
            current.dsh.profile.bundles = current.dsh.profile.bundles.filter(
              (entry) => entry !== PLUGIN_NAME,
            )
          }
          writeFileSync(pkgPath, `${JSON.stringify(current, null, 2)}\n`)
          return { code: 0, stdout: '', stderr: '' }
        }
        return undefined
      },
    })
    const code = await h.run(['uninstall', '--profile', 'dev'])
    expect(code).toBe(0)
    expect(h.calls.dsh.map((call) => call.args)).toEqual([
      ['--version'],
      ['plugin', '--profile', 'dev', 'ls', '--depth', '0', '--json'],
      ['plugin', '--profile', 'dev', 'remove', PLUGIN_NAME],
    ])
    expect(h.calls.stdout).toContain(`Removed ${PLUGIN_NAME} from DSH profile "dev"`)
    expect(h.calls.stdout).toContain('left untouched')
    const after = readProfileAt(pkgPath)
    expect(after.dependencies?.[PLUGIN_NAME]).toBeUndefined()
    expect(after.dsh?.profile?.bundles).toEqual(['@deepseek-ai/dsh-base'])
    expect(readFileSync(dataFile, 'utf8')).toBe('local-chat-history')

    const repeat = await h.run(['uninstall', '--profile', 'dev'])
    expect(repeat).toBe(0)
    expect(removeCalls(h)).toHaveLength(1)
    expect(h.calls.stdout).toContain('nothing to uninstall')
    expect(readFileSync(dataFile, 'utf8')).toBe('local-chat-history')
  })

  it('falls back to profile package.json dependencies when ls --json fails', async () => {
    const repo = makeRepoFixture()
    const dshHome = path.join(repo, 'dsh-home')
    const pkgPath = seedProfile(dshHome, 'dev', {
      name: 'dsh-profile-dev',
      dependencies: { [PLUGIN_NAME]: 'link:/tmp/fake-bundle' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', PLUGIN_NAME] } },
    })
    const h = createHarness({
      repo,
      dsh: (args) => {
        if (args.includes('ls')) return { code: 1, stdout: '', stderr: 'ls unavailable' }
        if (args.includes('remove')) {
          const current = readProfileAt(pkgPath)
          if (current.dependencies) delete current.dependencies[PLUGIN_NAME]
          if (current.dsh?.profile?.bundles) {
            current.dsh.profile.bundles = current.dsh.profile.bundles.filter(
              (entry) => entry !== PLUGIN_NAME,
            )
          }
          writeFileSync(pkgPath, `${JSON.stringify(current, null, 2)}\n`)
          return { code: 0, stdout: '', stderr: '' }
        }
        return undefined
      },
    })
    const code = await h.run(['uninstall', '--profile', 'dev'])
    expect(code).toBe(0)
    expect(removeCalls(h)).toHaveLength(1)
    expect(h.calls.stderr).toContain('falling back to the profile package.json')
    expect(h.calls.stdout).toContain('Removed')
  })

  it('falls back to profile package.json dependencies and reports nothing to uninstall when ls fails', async () => {
    const repo = makeRepoFixture()
    const dshHome = path.join(repo, 'dsh-home')
    seedProfile(dshHome, 'dev', {
      name: 'dsh-profile-dev',
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    })
    const h = createHarness({
      repo,
      dsh: (args) =>
        args.includes('ls') ? { code: 1, stdout: '', stderr: 'ls unavailable' } : undefined,
    })
    const code = await h.run(['uninstall', '--profile', 'dev'])
    expect(code).toBe(0)
    expect(removeCalls(h)).toHaveLength(0)
    expect(h.calls.stdout).toContain('not installed')
    expect(h.calls.stderr).toContain('falling back to the profile package.json')
  })

  it('treats an ls result with only unsavedDependencies as not installed', async () => {
    const repo = makeRepoFixture()
    const dshHome = path.join(repo, 'dsh-home')
    seedProfile(dshHome, 'dev', {
      name: 'dsh-profile-dev',
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    })
    const h = createHarness({
      repo,
      dsh: (args) =>
        args.includes('ls')
          ? {
              code: 0,
              stdout: JSON.stringify([
                {
                  name: 'dsh-profile-dev',
                  unsavedDependencies: { [PLUGIN_NAME]: { version: 'link:...' } },
                },
              ]),
              stderr: '',
            }
          : undefined,
    })
    expect(await h.run(['uninstall', '--profile', 'dev'])).toBe(0)
    expect(removeCalls(h)).toHaveLength(0)
    expect(h.calls.stdout).toContain('not installed')
  })

  it('cleans a stale bundle-only registration when pnpm reports ERR_PNPM_CANNOT_REMOVE_MISSING_DEPS', async () => {
    const repo = makeRepoFixture()
    const dshHome = path.join(repo, 'dsh-home')
    const pkgPath = seedProfile(dshHome, 'dev', {
      name: 'dsh-profile-dev',
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', PLUGIN_NAME] } },
    })
    const h = createHarness({
      repo,
      dsh: (args) =>
        args.includes('remove')
          ? {
              code: 1,
              stdout: '',
              stderr: `[ERR_PNPM_CANNOT_REMOVE_MISSING_DEPS] Cannot remove '${PLUGIN_NAME}': project has no dependencies of any kind`,
            }
          : undefined,
    })
    const code = await h.run(['uninstall', '--profile', 'dev'])
    expect(code).toBe(0)
    expect(removeCalls(h)).toHaveLength(1)
    expect(h.calls.stdout).toContain('stale bundle registration')
    const after = readProfileAt(pkgPath)
    expect(after.dsh?.profile?.bundles).toEqual(['@deepseek-ai/dsh-base'])
    expect(after.dependencies).toEqual({})
  })

  it('dry-run only runs dsh --version and prints the remove command for an installed plugin', async () => {
    const h = createHarness()
    const pkgPath = seedProfile(h.dshHome, 'dev', {
      name: 'dsh-profile-dev',
      dependencies: { [PLUGIN_NAME]: 'link:/tmp/fake-bundle' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', PLUGIN_NAME] } },
    })
    const before = readFileSync(pkgPath)
    const code = await h.run(['uninstall', '--profile', 'dev', '--dry-run'])
    expect(code).toBe(0)
    expect(h.calls.dsh.map((call) => call.args)).toEqual([['--version']])
    expect(h.calls.stdout).toContain(
      `[dry-run] Would run: dsh plugin --profile dev remove ${PLUGIN_NAME}`,
    )
    expect(readFileSync(pkgPath).equals(before)).toBe(true)
    expect(existsSync(path.join(h.dshHome, 'profiles', 'dev', '.plugin-manager'))).toBe(false)
  })

  it('dry-run treats a profile with neither dependency nor bundle entry as a no-op', async () => {
    const h = createHarness()
    const pkgPath = seedProfile(h.dshHome, 'dev', {
      name: 'dsh-profile-dev',
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    })
    const before = readFileSync(pkgPath)
    const code = await h.run(['uninstall', '--profile', 'dev', '--dry-run'])
    expect(code).toBe(0)
    expect(h.calls.dsh.map((call) => call.args)).toEqual([['--version']])
    expect(h.calls.stdout).toContain('[dry-run] no-op')
    expect(readFileSync(pkgPath).equals(before)).toBe(true)
  })

  it('dry-run reports a bundle-only registration as removable without calling remove', async () => {
    const h = createHarness()
    seedProfile(h.dshHome, 'dev', {
      name: 'dsh-profile-dev',
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', PLUGIN_NAME] } },
    })
    const code = await h.run(['uninstall', '--profile', 'dev', '--dry-run'])
    expect(code).toBe(0)
    expect(h.calls.dsh.map((call) => call.args)).toEqual([['--version']])
    expect(h.calls.stdout).toContain(`Would run: dsh plugin --profile dev remove ${PLUGIN_NAME}`)
  })

  it('reports a failed remove and leaves the profile untouched', async () => {
    const repo = makeRepoFixture()
    const dshHome = path.join(repo, 'dsh-home')
    const pkgPath = seedProfile(dshHome, 'dev', {
      name: 'dsh-profile-dev',
      dependencies: { [PLUGIN_NAME]: 'link:/tmp/fake-bundle' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', PLUGIN_NAME] } },
    })
    const before = readFileSync(pkgPath)
    const h = createHarness({
      repo,
      dsh: (args) => {
        if (args.includes('ls')) {
          return {
            code: 0,
            stdout: JSON.stringify([
              {
                name: 'dsh-profile-dev',
                dependencies: { [PLUGIN_NAME]: { from: PLUGIN_NAME, version: 'link:...' } },
              },
            ]),
            stderr: '',
          }
        }
        if (args.includes('remove')) return { code: 1, stdout: '', stderr: 'remove exploded' }
        return undefined
      },
    })
    const code = await h.run(['uninstall', '--profile', 'dev'])
    expect(code).toBe(1)
    expect(h.calls.stderr).toContain('remove exploded')
    expect(h.calls.stderr).toContain('failed')
    expect(readFileSync(pkgPath).equals(before)).toBe(true)
  })

  it('fails when remove claims success but the plugin is still registered', async () => {
    const repo = makeRepoFixture()
    const dshHome = path.join(repo, 'dsh-home')
    seedProfile(dshHome, 'dev', {
      name: 'dsh-profile-dev',
      dependencies: { [PLUGIN_NAME]: 'link:/tmp/fake-bundle' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', PLUGIN_NAME] } },
    })
    const h = createHarness({
      repo,
      dsh: (args) => {
        if (args.includes('ls')) {
          return {
            code: 0,
            stdout: JSON.stringify([
              {
                name: 'dsh-profile-dev',
                dependencies: { [PLUGIN_NAME]: { from: PLUGIN_NAME, version: 'link:...' } },
              },
            ]),
            stderr: '',
          }
        }
        if (args.includes('remove')) return { code: 0, stdout: '', stderr: '' }
        return undefined
      },
    })
    const code = await h.run(['uninstall', '--profile', 'dev'])
    expect(code).toBe(1)
    expect(h.calls.stderr).toContain('still listed')
  })

  it('fails cleanly on a malformed profile package.json without calling dsh', async () => {
    const h = createHarness()
    const file = profilePackagePath(h.dshHome, 'dev')
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, '{ not json')
    const code = await h.run(['uninstall', '--profile', 'dev'])
    expect(code).toBe(1)
    expect(h.calls.dsh).toHaveLength(0)
    expect(h.calls.stderr).toContain('not valid JSON')
    expect(readFileSync(file, 'utf8')).toBe('{ not json')
  })
})

describe('build.mjs command line', () => {
  it('--help documents the dev bundle and --result-json', () => {
    const result = spawnSync(process.execPath, [buildScript, '--help'], {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true,
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('--result-json <filePath>')
    expect(result.stdout).toContain('dist/bundle')
  })

  it('accepts a leading -- separator when invoked directly through node', () => {
    const result = spawnSync(process.execPath, [buildScript, '--', '--help'], {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true,
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('--result-json <filePath>')
  })

  it('rejects unknown flags and missing option values with exit code 2', () => {
    const unknown = spawnSync(process.execPath, [buildScript, '--bogus'], {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true,
    })
    expect(unknown.status).toBe(2)
    expect(unknown.stderr).toContain('Unknown argument')

    const missingValue = spawnSync(process.execPath, [buildScript, '--result-json'], {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true,
    })
    expect(missingValue.status).toBe(2)
    expect(missingValue.stderr).toContain('--result-json requires a value')
  })
})

// ---------------------------------------------------------------------------
// Real DSH smoke test (only where a tested DSH 0.3.x/0.4.x client is on PATH).
// ---------------------------------------------------------------------------

const dshBinary = findOnPath('dsh')
let dshVersionProbe: string | undefined
if (dshBinary) {
  const probeHome = mkdtempSync(path.join(os.tmpdir(), 'coworker-dsh-version-probe-'))
  try {
    const probe = await runDsh(['--version'], {
      capture: true,
      env: { ...process.env, DSH_HOME: probeHome },
    })
    if (probe.code === 0) dshVersionProbe = `${probe.stdout}${probe.stderr}`.trim()
  } finally {
    rmSync(probeHome, { recursive: true, force: true })
  }
}
/** The release series the installer and the smoke test are verified against. */
const TESTED_DSH_SERIES = [3, 4]
function isTestedDshVersion(probe: string | undefined): boolean {
  if (probe === undefined) return false
  const match = /(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/.exec(probe)
  return match !== null && Number(match[1]) === 0 && TESTED_DSH_SERIES.includes(Number(match[2]))
}
const dshSmokeSupported = isTestedDshVersion(dshVersionProbe)
if (dshBinary && !dshSmokeSupported) {
  console.warn(
    `[manage.test] dsh is on PATH but its version (${JSON.stringify(dshVersionProbe)}) is outside 0.3.x/0.4.x; skipping the real DSH smoke test.`,
  )
}

interface SpawnedCommand {
  status: number | null
  stdout: string
  stderr: string
}

function normalizeForCompare(filePath: string): string {
  const normalized = path.resolve(filePath).replace(/\\/g, '/')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/**
 * Move a directory to another location. renameSync throws EXDEV across volumes
 * (e.g. os.tmpdir() on another drive than the repository), so fall back to a
 * copy followed by removing the source.
 */
function moveDirectory(source: string, destination: string): void {
  try {
    renameSync(source, destination)
  } catch {
    cpSync(source, destination, { recursive: true })
    rmSync(source, { recursive: true, force: true })
  }
}

function fileDependencyPath(spec: string | undefined): string | undefined {
  if (spec === undefined || !spec.startsWith('file:')) return undefined
  return normalizeForCompare(spec.slice('file:'.length))
}

function stagedArtifactPath(artifactsDir: string, tgz: string): string {
  const sha8 = sha256OfFile(tgz).slice(0, 8)
  return path.join(artifactsDir, `${path.basename(tgz).replace(/\.tgz$/i, '')}-${sha8}.tgz`)
}

async function makeSyntheticTgz(work: string, marker: string): Promise<string> {
  const directory = path.join(work, `synthetic-${marker}`)
  mkdirSync(path.join(directory, 'dist'), { recursive: true })
  writeFileSync(
    path.join(directory, 'package.json'),
    `${JSON.stringify(
      {
        name: PLUGIN_NAME,
        version: manifest.version,
        private: true,
        type: 'module',
        description: `manage e2e fixture ${marker}`,
        license: 'MIT',
        files: ['dist/index.js', 'dist/client.js', 'cordis.patch.yml'],
        dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } },
      },
      null,
      2,
    )}\n`,
  )
  writeFileSync(
    path.join(directory, 'cordis.patch.yml'),
    "- insert:\n    - id: coworker-im\n      name: '@virtualbeings/dsh-plugin-coworker-im'\n      config: {}\n",
  )
  writeFileSync(
    path.join(directory, 'dist', 'index.js'),
    `export const e2eMarker = ${JSON.stringify(marker)}\n`,
  )
  writeFileSync(
    path.join(directory, 'dist', 'client.js'),
    `window.__e2eMarker = ${JSON.stringify(marker)}\n`,
  )
  const output = path.join(work, `coworker-im-e2e-${marker}.tgz`)
  const pack = await runPnpm(['pack', '--out', output], { cwd: directory, capture: true })
  expect(pack.code, `pnpm pack failed\n${pack.stdout}\n${pack.stderr}`).toBe(0)
  return output
}

function installedMarkerFile(dshHome: string, profile: string): string {
  return path.join(
    dshHome,
    'profiles',
    profile,
    'node_modules',
    '@virtualbeings',
    'dsh-plugin-coworker-im',
    'dist',
    'index.js',
  )
}

/** A content fingerprint of a directory tree, or null when it does not exist. */
function bundleFingerprint(dir: string): string | null {
  if (!existsSync(dir)) return null
  const hash = createHash('sha256')
  for (const entry of readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()) {
    const file = path.join(dir, entry)
    if (statSync(file).isFile()) hash.update(entry).update('\0').update(readFileSync(file))
  }
  return hash.digest('hex')
}

/**
 * A disposable repository root for the real-DSH smoke test: it holds just enough
 * of the workspace to run the copied `manage.mjs` and `build.mjs` (plugin
 * sources/scripts, the two build helpers, the icon, and a junction to the real
 * plugin's `node_modules`). The smoke test builds and cleans this copy, so the
 * checkout's real `dist/bundle` and `.artifacts/` are never moved or rewritten.
 */
function makeSmokeRepo(work: string): string {
  const smokeRepo = path.join(work, 'repo')
  const smokePlugin = path.join(smokeRepo, 'packages', 'dsh-plugin')
  mkdirSync(path.join(smokePlugin, 'scripts'), { recursive: true })
  mkdirSync(path.join(smokeRepo, 'scripts', 'lib'), { recursive: true })
  mkdirSync(path.join(smokeRepo, 'scripts', 'build'), { recursive: true })
  mkdirSync(path.join(smokeRepo, 'apps', 'web', 'public'), { recursive: true })
  copyFileSync(path.join(repoRoot, 'package.json'), path.join(smokeRepo, 'package.json'))
  writeFileSync(
    path.join(smokeRepo, 'pnpm-workspace.yaml'),
    "packages:\n  - 'packages/*'\n",
    'utf8',
  )
  copyFileSync(
    path.join(repoRoot, 'scripts', 'lib', 'execTool.mjs'),
    path.join(smokeRepo, 'scripts', 'lib', 'execTool.mjs'),
  )
  copyFileSync(
    path.join(repoRoot, 'scripts', 'build', 'third-party-notices.mjs'),
    path.join(smokeRepo, 'scripts', 'build', 'third-party-notices.mjs'),
  )
  copyFileSync(
    path.join(repoRoot, 'apps', 'web', 'public', 'favicon.png'),
    path.join(smokeRepo, 'apps', 'web', 'public', 'favicon.png'),
  )
  for (const file of ['package.json', 'cordis.patch.yml', 'README.md']) {
    copyFileSync(path.join(packageDir, file), path.join(smokePlugin, file))
  }
  cpSync(path.join(packageDir, 'scripts'), path.join(smokePlugin, 'scripts'), { recursive: true })
  cpSync(path.join(packageDir, 'src'), path.join(smokePlugin, 'src'), { recursive: true })
  cpSync(path.join(packageDir, 'locale'), path.join(smokePlugin, 'locale'), { recursive: true })
  symlinkSync(
    path.join(packageDir, 'node_modules'),
    path.join(smokePlugin, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  return smokeRepo
}

describe.skipIf(!dshSmokeSupported)('real dsh smoke (isolated DSH_HOME + workspace copy)', () => {
  it('dev link -> hashed tgz v1 -> hashed tgz v2 -> dist/bundle removed -> dev link -> uninstall keeps data -> repeat uninstall', async () => {
    const work = makeTempDir('e2e-work')
    const dshHome = makeTempDir('e2e-home')
    const realBundleDir = path.join(packageDir, 'dist', 'bundle')
    const realArtifactsDir = path.join(packageDir, '.artifacts')
    const realBundleBefore = bundleFingerprint(realBundleDir)
    const realArtifactsBefore = existsSync(realArtifactsDir)
      ? readdirSync(realArtifactsDir).sort()
      : null
    const smokeRepo = makeSmokeRepo(work)
    const smokePlugin = path.join(smokeRepo, 'packages', 'dsh-plugin')
    const artifactsDir = path.join(smokePlugin, '.artifacts')
    const bundleDir = path.join(smokePlugin, 'dist', 'bundle')
    const backupDir = path.join(work, 'bundle-backup')
    const smokeManage = path.join(smokePlugin, 'scripts', 'manage.mjs')
    const env: NodeJS.ProcessEnv = { ...process.env, DSH_HOME: dshHome }
    delete env.COWORKER_DSH_PROFILE

    const runManage = (args: string[]): SpawnedCommand => {
      const result = spawnSync(process.execPath, [smokeManage, ...args], {
        cwd: smokeRepo,
        env,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
      })
      if (result.error) throw result.error
      return { status: result.status, stdout: result.stdout, stderr: result.stderr }
    }
    const expectOk = (result: SpawnedCommand, label: string): void => {
      expect(result.status, `${label}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(
        0,
      )
    }

    let stagedV1: string | undefined
    let stagedV2: string | undefined
    try {
      // 1. A never-initialized profile is untouched: no dsh call, no profile directory.
      const missing = runManage(['uninstall', '--profile', 'never-existed'])
      expectOk(missing, 'uninstall never-existed')
      expect(missing.stdout).toContain('not initialized')
      expect(existsSync(path.join(dshHome, 'profiles', 'never-existed'))).toBe(false)
      expect(existsSync(path.join(dshHome, 'profiles'))).toBe(false)

      // 2. Dev install: build dist/bundle and link it.
      const dev = runManage(['install', '--profile', 'smoke'])
      expectOk(dev, 'install dev bundle')
      expect(dev.stdout).toContain('dev-link')
      expect(dev.stdout).toContain('Installed')
      let profile = readProfile(dshHome, 'smoke')
      expect(profile.dependencies?.[PLUGIN_NAME]?.toLowerCase()).toContain('dsh-plugin/dist/bundle')
      expect(profile.dsh?.profile?.bundles).toContain(PLUGIN_NAME)
      expect(existsSync(bundleDir)).toBe(true)

      // 3. Same-version artifacts v1 and v2, added directly (no remove in between).
      const tgzV1 = await makeSyntheticTgz(work, 'v1')
      const tgzV2 = await makeSyntheticTgz(work, 'v2')
      stagedV1 = stagedArtifactPath(artifactsDir, tgzV1)
      stagedV2 = stagedArtifactPath(artifactsDir, tgzV2)
      expect(stagedV1).not.toBe(stagedV2)

      const addV1 = runManage(['install', '--profile', 'smoke', '--artifact', tgzV1])
      expectOk(addV1, 'install artifact v1')
      expect(addV1.stdout).toContain('artifact-tgz')
      expect(existsSync(stagedV1)).toBe(true)
      profile = readProfile(dshHome, 'smoke')
      expect(fileDependencyPath(profile.dependencies?.[PLUGIN_NAME])).toBe(
        normalizeForCompare(stagedV1),
      )
      expect(readFileSync(installedMarkerFile(dshHome, 'smoke'), 'utf8')).toContain(
        'e2eMarker = "v1"',
      )

      const addV2 = runManage(['install', '--profile', 'smoke', '--artifact', tgzV2])
      expectOk(addV2, 'install artifact v2')
      expect(addV2.stdout).toContain('artifact-tgz')
      expect(existsSync(stagedV2)).toBe(true)
      profile = readProfile(dshHome, 'smoke')
      expect(fileDependencyPath(profile.dependencies?.[PLUGIN_NAME])).toBe(
        normalizeForCompare(stagedV2),
      )
      expect(readFileSync(installedMarkerFile(dshHome, 'smoke'), 'utf8')).toContain(
        'e2eMarker = "v2"',
      )

      // 4. Simulate build:clean removing dist/bundle in the disposable copy while its .artifacts remains.
      moveDirectory(bundleDir, backupDir)
      expect(existsSync(bundleDir)).toBe(false)
      expect(existsSync(stagedV1)).toBe(true)
      expect(existsSync(stagedV2)).toBe(true)

      const ls = await runDsh(['plugin', '--profile', 'smoke', 'ls', '--depth', '0', '--json'], {
        capture: true,
        env,
      })
      expect(ls.code, `${ls.stdout}\n${ls.stderr}`).toBe(0)
      const lsEntries = JSON.parse(ls.stdout) as Array<{
        dependencies?: Record<string, unknown>
      }>
      expect(Object.keys(lsEntries[0]?.dependencies ?? {})).toContain(PLUGIN_NAME)
      expect(ls.stdout).not.toContain('ENOENT')
      const artifactSpec = fileDependencyPath(profile.dependencies?.[PLUGIN_NAME])
      expect(artifactSpec).toBeDefined()
      expect(existsSync(artifactSpec ?? '')).toBe(true)

      // 5. Rebuild the dev bundle and switch back with a direct add (no remove).
      const rebuild = await runPnpm(['--filter', PLUGIN_NAME, 'run', 'build'], {
        cwd: smokeRepo,
        capture: true,
      })
      expect(rebuild.code, `${rebuild.stdout}\n${rebuild.stderr}`).toBe(0)
      expect(existsSync(bundleDir)).toBe(true)
      rmSync(backupDir, { recursive: true, force: true })

      const backToDev = runManage(['install', '--profile', 'smoke', '--no-build'])
      expectOk(backToDev, 'install dev bundle again')
      expect(backToDev.stdout).toContain('dev-link')
      profile = readProfile(dshHome, 'smoke')
      expect(profile.dependencies?.[PLUGIN_NAME]?.toLowerCase()).toContain('dsh-plugin/dist/bundle')
      expect(profile.dsh?.profile?.bundles).toContain(PLUGIN_NAME)

      // 6. Uninstall removes the registration and preserves local chat data.
      const dataFile = path.join(dshHome, 'profiles', 'smoke', 'coworker-im', 'messages.sqlite')
      mkdirSync(path.dirname(dataFile), { recursive: true })
      writeFileSync(dataFile, 'local-chat-history')
      const uninstall = runManage(['uninstall', '--profile', 'smoke'])
      expectOk(uninstall, 'uninstall smoke')
      expect(uninstall.stdout).toContain('Removed')
      expect(uninstall.stdout).toContain('left untouched')
      profile = readProfile(dshHome, 'smoke')
      expect(profile.dependencies?.[PLUGIN_NAME]).toBeUndefined()
      expect(profile.dsh?.profile?.bundles ?? []).not.toContain(PLUGIN_NAME)
      expect(readFileSync(dataFile, 'utf8')).toBe('local-chat-history')

      // 7. Repeating uninstall is an idempotent, structured no-op.
      const repeat = runManage(['uninstall', '--profile', 'smoke'])
      expectOk(repeat, 'repeat uninstall smoke')
      expect(repeat.stdout).toContain('not installed')
      expect(readFileSync(dataFile, 'utf8')).toBe('local-chat-history')
      expect(existsSync(bundleDir)).toBe(true)
    } finally {
      rmSync(work, { recursive: true, force: true })
      rmSync(dshHome, { recursive: true, force: true })
    }
    // The smoke test must leave this checkout's real built bundle and artifacts alone.
    expect(bundleFingerprint(realBundleDir)).toBe(realBundleBefore)
    expect(existsSync(realArtifactsDir) ? readdirSync(realArtifactsDir).sort() : null).toEqual(
      realArtifactsBefore,
    )
  }, 240_000)
})
