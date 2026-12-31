/**
 * Install or uninstall the CoWorker IM bundle in a DeepSeek Harness profile.
 *
 * DeepSeek Harness 0.3.x/0.4.x keeps profile plugins in `$DSH_HOME/profiles/<name>/package.json`.
 * This CLI always names the target profile explicitly (never the real `web` profile by
 * default), installs with a single `dsh plugin add` step, and never touches local chat
 * data. `--dry-run` validates everything and prints the plan without writing anything.
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  isMainModule,
  repoRoot as defaultRepoRoot,
  runDsh as defaultRunDsh,
  runPnpm as defaultRunPnpm,
} from '../../../scripts/lib/execTool.mjs'

/** The shape DSH 0.3.x/0.4.x expects for a plugin profile name. */
export const PROFILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

const PROFILE_ENV = 'COWORKER_DSH_PROFILE'
const UNINSTALL_ONLY_REFUSALS = ['--no-build', '--artifact', '--allow-external-dir']
const BUNDLE_REQUIRED_FILES = [
  'package.json',
  path.join('dist', 'index.js'),
  path.join('dist', 'client.js'),
]
const BUNDLE_FORBIDDEN_ENTRIES = ['.git', 'src']

const HELP = `CoWorker IM plugin installer for DeepSeek Harness profiles.

Usage:
  pnpm run dsh:install -- --profile <name> [--no-build] [--artifact <path>] [--allow-external-dir] [--dsh-bin <path>] [--dry-run]
  pnpm run dsh:uninstall -- --profile <name> [--dsh-bin <path>] [--dry-run]

From packages/dsh-plugin the same commands are:
  pnpm run plugin:install -- --profile <name> [...]
  pnpm run plugin:uninstall -- --profile <name> [...]

A leading \`--\` (as forwarded by pnpm) is ignored.

Commands:
  install
    --profile <name> is required. The default dev mode builds the bundle and adds
    packages/dsh-plugin/dist/bundle as a live link (mode dev-link); rebuilding updates
    the installed plugin in place.
      --artifact <path>
                     install an existing .tgz (staged into .artifacts/ under its content
                     hash, then added; mode artifact-tgz), or an existing bundle directory.
      --no-build     skip the dev build; requires an existing dist/bundle.
      --allow-external-dir
                     allow an --artifact directory outside the repository (mode
                     external-dir-link). Without it, external directories are refused.
                     Windows risk: pnpm link: junctions can be cleared when switching
                     between a linked directory and a .tgz install; keep a backup.

  uninstall
    Remove the plugin registration from an existing profile and leave local chat data
    and credentials untouched. Idempotent. A profile whose package.json does not exist
    is never touched and \`dsh plugin\` is not called for it.

Options:
  --profile <name>          Required, or set COWORKER_DSH_PROFILE. Must match
                            /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.
  --dsh-bin <path>          dsh executable to use instead of resolving \`dsh\` on PATH.
  --dry-run                 Validate arguments and the target, run only read-only checks
                            (\`dsh --version\`, hash checks), print the planned commands and
                            change nothing: no build, no .artifacts/ or temporary files,
                            no \`dsh plugin add\` / \`remove\`, and no profile initialization.
  -h, --help                Show this help.

Environment:
  DSH_HOME                  DSH home directory (default: ~/.dsh).
  COWORKER_DSH_PROFILE      Fallback for --profile when the flag is omitted.

Exit codes: 0 success or nothing to do, 1 runtime failure, 2 usage/invalid target.
`

class UsageError extends Error {}

class CommandError extends Error {}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Normalize a path for comparison, folding case on Windows where the filesystem does. */
function canonical(filePath, platform) {
  const resolved = path.resolve(filePath)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isSamePath(left, right, platform) {
  return canonical(left, platform) === canonical(right, platform)
}

function isInside(parent, child, platform) {
  const relative = path.relative(canonical(parent, platform), canonical(child, platform))
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  )
}

function parseProfile(argv, env, command) {
  const missing = `Missing required --profile <name> (or set ${PROFILE_ENV}).
Choose a profile explicitly; Coworker never edits the real web profile implicitly:
  pnpm run dsh:${command} -- --profile dev
  pnpm run dsh:${command} -- --profile web`
  const value = argv.profile ?? env[PROFILE_ENV]
  if (value === undefined || value === '') throw new UsageError(missing)
  if (!PROFILE_PATTERN.test(value)) {
    throw new UsageError(
      `Invalid profile name ${JSON.stringify(value)}: must match ${PROFILE_PATTERN} ` +
        '(a letter or digit followed by up to 63 letters, digits, ".", "_" or "-").',
    )
  }
  return value
}

/**
 * Parse argv. Leading bare `--` tokens are dropped so both
 * `manage.mjs install --profile dev` and `pnpm run dsh:install -- --profile dev` work.
 */
export function parseCli(argv, env = process.env) {
  const args = argv.filter((token) => token !== '--')
  if (args.includes('--help') || args.includes('-h')) return { help: true }
  if (args.length === 0) {
    throw new UsageError('Missing subcommand: expected `install` or `uninstall`.')
  }
  const command = args.shift()
  if (command !== 'install' && command !== 'uninstall') {
    throw new UsageError(
      `Unknown subcommand ${JSON.stringify(command)}: expected \`install\` or \`uninstall\`.`,
    )
  }
  const options = {
    command,
    profile: undefined,
    noBuild: false,
    artifact: undefined,
    allowExternalDir: false,
    dshBin: undefined,
    dryRun: false,
  }
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]
    if (!token.startsWith('-')) {
      throw new UsageError(`Unexpected argument ${JSON.stringify(token)} for \`${command}\`.`)
    }
    const equals = token.indexOf('=')
    const name = equals === -1 ? token : token.slice(0, equals)
    const inline = equals === -1 ? undefined : token.slice(equals + 1)
    if (command === 'uninstall' && UNINSTALL_ONLY_REFUSALS.includes(name)) {
      throw new UsageError(
        `${name} is not accepted by uninstall: it only removes the plugin registration. ` +
          `Use \`install\` for build and artifact options.`,
      )
    }
    const takeValue = (label) => {
      if (inline !== undefined) {
        if (inline === '') throw new UsageError(`${label} requires a non-empty value`)
        return inline
      }
      const value = args[index + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new UsageError(`${label} requires a value`)
      }
      index += 1
      return value
    }
    switch (name) {
      case '--profile':
        options.profile = takeValue('--profile')
        break
      case '--artifact':
        if (command !== 'install') throw new UsageError('--artifact is not accepted by uninstall')
        options.artifact = takeValue('--artifact')
        break
      case '--dsh-bin':
        options.dshBin = takeValue('--dsh-bin')
        break
      case '--no-build':
        if (inline !== undefined) throw new UsageError('--no-build does not take a value')
        options.noBuild = true
        break
      case '--allow-external-dir':
        if (inline !== undefined) throw new UsageError('--allow-external-dir does not take a value')
        options.allowExternalDir = true
        break
      case '--dry-run':
        if (inline !== undefined) throw new UsageError('--dry-run does not take a value')
        options.dryRun = true
        break
      default:
        throw new UsageError(`Unknown option ${JSON.stringify(token)} for \`${command}\`.`)
    }
  }
  options.profile = parseProfile(options, env, command)
  return options
}

function createContext(options, deps) {
  const requestedRepo = path.resolve(deps.repoRoot ?? defaultRepoRoot)
  // Resolve the repo root once so every containment check compares real paths.
  const repoRoot = realpathSync(requestedRepo)
  const packageDir = path.join(repoRoot, 'packages', 'dsh-plugin')
  let manifest
  try {
    manifest = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8'))
  } catch (error) {
    throw new CommandError(
      `Cannot read the dsh-plugin manifest at ${packageDir}: ${messageOf(error)}`,
    )
  }
  if (typeof manifest?.name !== 'string' || typeof manifest?.version !== 'string') {
    throw new CommandError(
      `The dsh-plugin manifest at ${packageDir} must declare name and version.`,
    )
  }
  const env = deps.env ?? process.env
  const cwd = deps.cwd ?? process.cwd()
  const stdout = deps.stdout ?? ((text) => process.stdout.write(text))
  const stderr = deps.stderr ?? ((text) => process.stderr.write(text))
  return {
    repoRoot,
    packageDir,
    name: manifest.name,
    version: manifest.version,
    devBundle: path.join(packageDir, 'dist', 'bundle'),
    artifactsDir: path.join(packageDir, '.artifacts'),
    profile: options.profile,
    dryRun: options.dryRun,
    allowExternalDir: options.allowExternalDir,
    platform: deps.platform ?? process.platform,
    arch: deps.arch ?? process.arch,
    env,
    cwd,
    stdout,
    stderr,
    dshBin: options.dshBin === undefined ? undefined : path.resolve(cwd, options.dshBin),
    runPnpm: deps.runPnpm ?? defaultRunPnpm,
    runDsh: deps.runDsh ?? defaultRunDsh,
  }
}

function print(ctx, line = '') {
  ctx.stdout(`${line}\n`)
}

function printDryRun(ctx, line) {
  print(ctx, `[dry-run] ${line}`)
}

function warn(ctx, line) {
  ctx.stderr(`Warning: ${line}\n`)
}

function emitCaptured(ctx, result) {
  const detail = [result.stdout, result.stderr]
    .map((part) => (part ?? '').trim())
    .filter(Boolean)
    .join('\n')
  if (detail) ctx.stderr(`${detail}\n`)
}

/** The DSH release series this installer is tested against. */
const TESTED_DSH_SERIES = [3, 4]

function parseDshVersion(output) {
  const match = /(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/.exec(output)
  if (!match) return undefined
  return { major: Number(match[1]), minor: Number(match[2]), text: match[0] }
}

/**
 * Run `dsh --version` and warn when the client is outside the tested 0.3.x/0.4.x range.
 * This is a read-only check; install and uninstall of an existing profile run it.
 */
async function checkDshVersion(ctx) {
  const result = await runDshCommand(ctx, ['--version'])
  if (result.code !== 0) {
    emitCaptured(ctx, result)
    throw new CommandError(`\`dsh --version\` failed (exit ${result.code}).`)
  }
  const version = parseDshVersion(`${result.stdout ?? ''}${result.stderr ?? ''}`)
  if (!version) {
    warn(
      ctx,
      'could not determine the DSH version from `dsh --version`; this installer is tested against DSH 0.3.x/0.4.x.',
    )
    return undefined
  }
  if (version.major !== 0 || !TESTED_DSH_SERIES.includes(version.minor)) {
    const tested = TESTED_DSH_SERIES.map((minor) => `0.${minor}.x`).join('/')
    warn(
      ctx,
      `DSH ${version.text} is outside the tested ${tested} range. Plugin install/uninstall behavior may differ; continue with care.`,
    )
  }
  return version
}

async function runDshCommand(ctx, args) {
  try {
    return await ctx.runDsh(args, {
      capture: true,
      dshBin: ctx.dshBin,
      env: ctx.env,
      cwd: ctx.cwd,
    })
  } catch (error) {
    throw new CommandError(`Cannot run dsh: ${messageOf(error)}`)
  }
}

async function runPnpmCommand(ctx, args, { capture = false } = {}) {
  return ctx.runPnpm(args, { cwd: ctx.repoRoot, env: ctx.env, capture })
}

async function sha256File(file) {
  return createHash('sha256')
    .update(await readFile(file))
    .digest('hex')
}

function describeTarget(rawPath, label) {
  let stats
  try {
    stats = statSync(rawPath)
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      throw new UsageError(`${label} does not exist: ${rawPath}`)
    }
    throw new UsageError(`Cannot access ${label} ${rawPath}: ${messageOf(error)}`)
  }
  let realPath
  try {
    realPath = realpathSync(rawPath)
  } catch (error) {
    throw new UsageError(`Cannot resolve ${label} ${rawPath}: ${messageOf(error)}`)
  }
  if (stats.isDirectory()) return { kind: 'directory', realPath }
  if (stats.isFile()) return { kind: 'file', realPath }
  throw new UsageError(`Unsupported target ${rawPath}: expected a .tgz file or a bundle directory.`)
}

function requireDevBundle(ctx) {
  if (!existsSync(ctx.devBundle)) {
    throw new UsageError(
      `The dev bundle does not exist: ${ctx.devBundle}. ` +
        `Run \`pnpm --filter ${ctx.name} run build\` first, or omit --no-build.`,
    )
  }
  return describeTarget(ctx.devBundle, 'dev bundle')
}

/**
 * Check a directory target: content guard first for external directories, then the
 * realpath containment guard, then the required files. Returns whether it is external.
 */
function validateBundleDirectory(ctx, realDir) {
  const external = !isInside(ctx.repoRoot, realDir, ctx.platform)
  if (!external) {
    if (!isSamePath(realDir, ctx.devBundle, ctx.platform)) {
      throw new UsageError(
        `Refusing to link ${realDir}: inside the repository only packages/dsh-plugin/dist/bundle may be installed as a directory.`,
      )
    }
  } else {
    if (!ctx.allowExternalDir) {
      throw new UsageError(
        `Refusing to link external directory ${realDir}: pass --allow-external-dir to accept the risk. ` +
          'On Windows, pnpm link: junctions can be cleared when switching between directory and .tgz installs.',
      )
    }
  }
  for (const required of BUNDLE_REQUIRED_FILES) {
    const file = path.join(realDir, required)
    let stats
    try {
      stats = statSync(file)
    } catch {
      stats = undefined
    }
    if (!stats?.isFile()) {
      const hint = isSamePath(realDir, ctx.devBundle, ctx.platform)
        ? ` Run \`pnpm --filter ${ctx.name} run build\` first, or omit --no-build.`
        : ''
      throw new UsageError(`Invalid bundle directory ${realDir}: missing ${required}.${hint}`)
    }
  }
  for (const forbidden of BUNDLE_FORBIDDEN_ENTRIES) {
    if (existsSync(path.join(realDir, forbidden))) {
      throw new UsageError(
        `Refusing to install ${realDir}: a bundle directory must not contain .git or src/.`,
      )
    }
  }
  if (external) {
    warn(
      ctx,
      `installing external directory ${realDir} through a pnpm "link:" junction. On Windows, switching ` +
        'between a linked directory and a .tgz install can clear the linked directory. Keep a backup and ' +
        'prefer the default dev bundle or a .tgz artifact.',
    )
  }
  return { external }
}

/**
 * Read-only plan for a .tgz target: hash the source, decide the content-hashed staging
 * path and whether an existing staged copy matches. Performs no writes.
 */
async function planTgz(ctx, sourcePath, realPath) {
  const sourceExtensionOk = /\.tgz$/i.test(sourcePath) || /\.tgz$/i.test(realPath)
  if (!sourceExtensionOk) {
    throw new UsageError(
      `Unsupported file target ${sourcePath}: only .tgz archives can be installed (use --artifact <file.tgz>).`,
    )
  }
  let sha256
  try {
    sha256 = await sha256File(realPath)
  } catch (error) {
    throw new CommandError(`Cannot read artifact ${realPath}: ${messageOf(error)}`)
  }
  const sha8 = sha256.slice(0, 8)
  const preferredName = /\.tgz$/i.test(sourcePath) ? sourcePath : realPath
  const base = path.basename(preferredName).replace(/\.tgz$/i, '')
  const realBase = path.basename(realPath)
  const stem = realBase.replace(/\.tgz$/i, '').toLowerCase()
  const carriesHash = new RegExp(`(^|-)${sha8}(-|$)`).test(stem)
  const inArtifacts = isSamePath(path.dirname(realPath), ctx.artifactsDir, ctx.platform)
  if (inArtifacts && carriesHash) {
    return { sha256, sha8, stagedPath: realPath, action: 'direct' }
  }
  const stagedPath = path.join(ctx.artifactsDir, `${base}-${sha8}.tgz`)
  if (existsSync(stagedPath)) {
    let existing
    try {
      existing = await sha256File(stagedPath)
    } catch {
      existing = undefined
    }
    if (existing === sha256) return { sha256, sha8, stagedPath, action: 'reuse' }
    return { sha256, sha8, stagedPath, action: 'replace' }
  }
  return { sha256, sha8, stagedPath, action: 'copy' }
}

/**
 * Materialize a planned staged copy: copy to `.tmp-<pid>-<rand>` in `.artifacts/`,
 * verify its sha256, then atomically rename it to `<base>-<sha8>.tgz`.
 */
async function stageTgz(ctx, plan, realPath) {
  if (plan.action !== 'copy' && plan.action !== 'replace') return
  await mkdir(ctx.artifactsDir, { recursive: true })
  const temporary = path.join(
    ctx.artifactsDir,
    `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`,
  )
  try {
    await copyFile(realPath, temporary)
    const copied = await sha256File(temporary)
    if (copied !== plan.sha256) {
      throw new CommandError(
        `Staged copy of ${realPath} has sha256 ${copied}, expected ${plan.sha256}; aborting before install.`,
      )
    }
    await rename(temporary, plan.stagedPath)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

/**
 * Explicit `<name>@file:<path>` specifier so pnpm v11 replaces an existing
 * `link:` directory entry in `pnpm-lock.yaml` in one atomic `add` step.
 */
function tgzInstallSpec(ctx, stagedPath) {
  return `${ctx.name}@file:${stagedPath}`
}

function describeTgzPlan(ctx, mode, plan, sourcePath) {
  printDryRun(ctx, `Target: ${sourcePath} (${mode})`)
  printDryRun(ctx, `sha256: ${plan.sha256}`)
  switch (plan.action) {
    case 'direct':
      printDryRun(
        ctx,
        `already a content-hashed artifact; would use it directly: ${plan.stagedPath}`,
      )
      break
    case 'reuse':
      printDryRun(
        ctx,
        `staged copy already exists with matching sha256; would reuse it: ${plan.stagedPath}`,
      )
      break
    case 'replace':
      printDryRun(
        ctx,
        `existing staged copy is corrupt (sha256 mismatch); would atomically replace it: ${plan.stagedPath}`,
      )
      break
    default:
      printDryRun(ctx, `would atomically copy the artifact to: ${plan.stagedPath}`)
      break
  }
  printDryRun(
    ctx,
    `Would run: dsh plugin --profile ${ctx.profile} add ${tgzInstallSpec(ctx, plan.stagedPath)}`,
  )
}

function printInstallSuccess(ctx, details) {
  print(ctx, `Installed ${ctx.name} into DSH profile "${ctx.profile}" (${details.mode}).`)
  print(ctx, `  Source: ${details.sourcePath}`)
  if (details.stagedPath && !isSamePath(details.stagedPath, details.sourcePath, ctx.platform)) {
    print(ctx, `  Staged artifact: ${details.stagedPath}`)
  }
  if (details.bundlePath) print(ctx, `  Unpacked bundle: ${details.bundlePath}`)
  if (details.sha256) print(ctx, `  sha256: ${details.sha256}`)
  if (details.mode === 'dev-link') {
    print(
      ctx,
      '  The profile links this directory live; rebuilding the bundle updates it in place.',
    )
  }
  if (details.mode === 'external-dir-link') {
    print(ctx, '  The profile links this external directory live; keep the directory in place.')
  }
  print(
    ctx,
    `Reload the DSH profile to load the updated plugin: restart DSH or run \`dsh --profile ${ctx.profile}\`.`,
  )
}

async function addPlugin(ctx, targetPath) {
  const result = await runDshCommand(ctx, ['plugin', '--profile', ctx.profile, 'add', targetPath])
  if (result.code !== 0) {
    emitCaptured(ctx, result)
    throw new CommandError(
      `\`dsh plugin --profile ${ctx.profile} add ${targetPath}\` failed (exit ${result.code}).`,
    )
  }
}

async function installResolvedTarget(ctx, target, mode) {
  if (target.kind === 'file') {
    const plan = await planTgz(ctx, target.sourcePath, target.realPath)
    if (ctx.dryRun) {
      describeTgzPlan(ctx, mode, plan, target.sourcePath)
      return
    }
    await stageTgz(ctx, plan, target.realPath)
    await addPlugin(ctx, tgzInstallSpec(ctx, plan.stagedPath))
    printInstallSuccess(ctx, {
      mode,
      sourcePath: target.sourcePath,
      stagedPath: plan.stagedPath,
      sha256: plan.sha256,
      bundlePath: target.bundlePath,
    })
    return
  }

  const { external } = validateBundleDirectory(ctx, target.realPath)
  const actualMode = external ? 'external-dir-link' : 'dev-link'
  if (ctx.dryRun) {
    printDryRun(ctx, `Target: ${target.realPath} (${actualMode})`)
    printDryRun(ctx, `Would run: dsh plugin --profile ${ctx.profile} add ${target.realPath}`)
    return
  }
  await addPlugin(ctx, target.realPath)
  printInstallSuccess(ctx, { mode: actualMode, sourcePath: target.realPath })
}

async function install(ctx, options) {
  await checkDshVersion(ctx)

  if (options.artifact !== undefined) {
    const rawPath = path.resolve(ctx.cwd, options.artifact)
    const target = describeTarget(rawPath, '--artifact')
    await installResolvedTarget(ctx, { ...target, sourcePath: rawPath }, 'artifact-tgz')
    return
  }

  if (ctx.dryRun) {
    if (options.noBuild) {
      const target = requireDevBundle(ctx)
      await installResolvedTarget(ctx, { ...target, sourcePath: ctx.devBundle }, 'dev-link')
      return
    }
    printDryRun(ctx, `Would run: pnpm --filter ${ctx.name} run build`)
    printDryRun(ctx, `Target: ${ctx.devBundle} (dev-link)`)
    printDryRun(ctx, `Would run: dsh plugin --profile ${ctx.profile} add ${ctx.devBundle}`)
    return
  }

  if (!options.noBuild) {
    const build = await runPnpmCommand(ctx, ['--filter', ctx.name, 'run', 'build'])
    if (build.code !== 0) {
      throw new CommandError(`\`pnpm --filter ${ctx.name} run build\` failed (exit ${build.code}).`)
    }
  }
  let target
  if (options.noBuild) {
    target = requireDevBundle(ctx)
  } else {
    try {
      target = describeTarget(ctx.devBundle, 'dev bundle')
    } catch (error) {
      if (error instanceof UsageError) {
        throw new CommandError(`The dev build finished but no bundle exists at ${ctx.devBundle}.`)
      }
      throw error
    }
  }
  await installResolvedTarget(ctx, { ...target, sourcePath: ctx.devBundle }, 'dev-link')
}

function resolveDshHome(ctx) {
  const configured = ctx.env.DSH_HOME
  if (typeof configured === 'string' && configured.length > 0) {
    return path.resolve(ctx.cwd, configured)
  }
  return path.join(os.homedir(), '.dsh')
}

function readProfilePackage(file) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    throw new CommandError(`Cannot read profile package.json at ${file}: ${messageOf(error)}`)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new CommandError(`Profile package.json at ${file} is not valid JSON: ${messageOf(error)}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CommandError(`Profile package.json at ${file} must contain a JSON object.`)
  }
  return parsed
}

function hasDependency(profile, name) {
  return (
    profile.dependencies !== null &&
    typeof profile.dependencies === 'object' &&
    !Array.isArray(profile.dependencies) &&
    Object.hasOwn(profile.dependencies, name)
  )
}

function listsBundle(profile, name) {
  const bundles = profile?.dsh?.profile?.bundles
  return Array.isArray(bundles) && bundles.includes(name)
}

function extractLsDependencies(stdout) {
  const text = String(stdout ?? '').trim()
  if (!text) return undefined
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    const start = text.indexOf('[')
    const end = text.lastIndexOf(']')
    if (start === -1 || end <= start) return undefined
    try {
      parsed = JSON.parse(text.slice(start, end + 1))
    } catch {
      return undefined
    }
  }
  const entry = Array.isArray(parsed) ? parsed[0] : parsed
  if (entry === null || typeof entry !== 'object') return undefined
  const dependencies = entry.dependencies
  if (dependencies === undefined) return {}
  if (dependencies === null || typeof dependencies !== 'object' || Array.isArray(dependencies)) {
    return undefined
  }
  return dependencies
}

async function probeInstalledDependencies(ctx) {
  const args = ['plugin', '--profile', ctx.profile, 'ls', '--depth', '0', '--json']
  let result
  try {
    result = await ctx.runDsh(args, {
      capture: true,
      dshBin: ctx.dshBin,
      env: ctx.env,
      cwd: ctx.cwd,
    })
  } catch (error) {
    warn(
      ctx,
      `could not run \`dsh plugin --profile ${ctx.profile} ls --depth 0 --json\` (${messageOf(error)}); falling back to the profile package.json.`,
    )
    return undefined
  }
  if (result.code !== 0) {
    warn(
      ctx,
      `\`dsh plugin --profile ${ctx.profile} ls --depth 0 --json\` failed (exit ${result.code}); falling back to the profile package.json.`,
    )
    return undefined
  }
  const dependencies = extractLsDependencies(result.stdout)
  if (dependencies === undefined) {
    warn(
      ctx,
      `could not parse the JSON from \`dsh plugin --profile ${ctx.profile} ls --depth 0 --json\`; falling back to the profile package.json.`,
    )
  }
  return dependencies
}

async function writeProfilePackage(file, profile) {
  const temporary = path.join(
    path.dirname(file),
    `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`,
  )
  try {
    await writeFile(temporary, `${JSON.stringify(profile, null, 2)}\n`, 'utf8')
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true })
    throw new CommandError(`Cannot update ${file}: ${messageOf(error)}`)
  }
}

function reportNothingToUninstall(ctx, profilePackage, { dryRun }) {
  if (dryRun) {
    printDryRun(ctx, `no-op: ${ctx.name} is not installed in profile "${ctx.profile}".`)
  } else {
    print(
      ctx,
      `${ctx.name} is not installed in DSH profile "${ctx.profile}"; nothing to uninstall.`,
    )
    print(ctx, `  Checked: ${profilePackage}`)
  }
}

async function uninstall(ctx) {
  const dshHome = resolveDshHome(ctx)
  const profileDirectory = path.join(dshHome, 'profiles', ctx.profile)
  const profilePackage = path.join(profileDirectory, 'package.json')

  // Zero-side-effect pre-check: a `dsh plugin --profile <typo> ls` call initializes a new
  // profile directory. Never call any dsh command until this file exists.
  if (!existsSync(profilePackage)) {
    const message = `Profile "${ctx.profile}" is not initialized at ${dshHome}; nothing to uninstall.`
    if (ctx.dryRun) printDryRun(ctx, `no-op: ${message}`)
    else print(ctx, message)
    return
  }

  let profile = readProfilePackage(profilePackage)

  // Read-only version contract check. A missing profile short-circuits above without
  // running dsh at all; an existing profile gets the usual off-series warning.
  await checkDshVersion(ctx)

  if (ctx.dryRun) {
    if (hasDependency(profile, ctx.name) || listsBundle(profile, ctx.name)) {
      printDryRun(ctx, `Would run: dsh plugin --profile ${ctx.profile} remove ${ctx.name}`)
    } else {
      reportNothingToUninstall(ctx, profilePackage, { dryRun: true })
    }
    return
  }

  const lsDependencies = await probeInstalledDependencies(ctx)
  const inLsDependencies = lsDependencies !== undefined && Object.hasOwn(lsDependencies, ctx.name)
  const installed =
    inLsDependencies || hasDependency(profile, ctx.name) || listsBundle(profile, ctx.name)
  if (!installed) {
    reportNothingToUninstall(ctx, profilePackage, { dryRun: false })
    return
  }

  const remove = await runDshCommand(ctx, ['plugin', '--profile', ctx.profile, 'remove', ctx.name])
  if (remove.code !== 0) {
    emitCaptured(ctx, remove)
    const combined = `${remove.stdout ?? ''}\n${remove.stderr ?? ''}`
    if (combined.includes('ERR_PNPM_CANNOT_REMOVE_MISSING_DEPS')) {
      profile = readProfilePackage(profilePackage)
      if (!hasDependency(profile, ctx.name) && !listsBundle(profile, ctx.name)) {
        print(ctx, `${ctx.name} was already removed from DSH profile "${ctx.profile}".`)
        return
      }
      if (!hasDependency(profile, ctx.name) && listsBundle(profile, ctx.name)) {
        // pnpm refuses to remove a dependency that is not declared. DSH leaves the stale
        // bundle list entry behind in that case, so clean that one field up locally.
        profile.dsh.profile.bundles = profile.dsh.profile.bundles.filter(
          (entry) => entry !== ctx.name,
        )
        await writeProfilePackage(profilePackage, profile)
        print(
          ctx,
          `Removed the stale bundle registration for ${ctx.name} from DSH profile "${ctx.profile}".`,
        )
        print(ctx, 'Local chat data and credentials in the profile directory were left untouched.')
        return
      }
    }
    throw new CommandError(
      `\`dsh plugin --profile ${ctx.profile} remove ${ctx.name}\` failed (exit ${remove.code}).`,
    )
  }

  const after = readProfilePackage(profilePackage)
  if (hasDependency(after, ctx.name) || listsBundle(after, ctx.name)) {
    throw new CommandError(
      `\`dsh plugin --profile ${ctx.profile} remove ${ctx.name}\` reported success, but the plugin is still listed in ${profilePackage}.`,
    )
  }
  print(ctx, `Removed ${ctx.name} from DSH profile "${ctx.profile}".`)
  print(ctx, 'Local chat data and credentials in the profile directory were left untouched.')
}

/**
 * Programmatic entry point. Returns the process exit code instead of exiting, so unit
 * tests can inject runners and output sinks. `deps` is optional; production uses the
 * shared execTool runners and the real repository layout.
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout ?? ((text) => process.stdout.write(text))
  const stderr = deps.stderr ?? ((text) => process.stderr.write(text))
  try {
    const parsed = parseCli(argv, deps.env ?? process.env)
    if (parsed.help) {
      stdout(HELP)
      return 0
    }
    const ctx = createContext(parsed, deps)
    if (parsed.command === 'install') {
      await install(ctx, parsed)
      return 0
    }
    await uninstall(ctx)
    return 0
  } catch (error) {
    if (error instanceof UsageError) {
      stderr(`Error: ${error.message}\n`)
      stderr('Run `node packages/dsh-plugin/scripts/manage.mjs --help` for usage.\n')
      return 2
    }
    stderr(`Error: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2))
}
