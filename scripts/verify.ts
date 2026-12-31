/**
 * 统一验证入口。顺序运行:
 *   version:check -> build -> typecheck -> lint -> format:check -> test -> conformance
 *   （`--ci` 追加）web:test -> web:build-freshness
 *
 * 用法:
 *   pnpm run verify        # 本地验证；缺少 Chromium 时浏览器用例可能跳过
 *   pnpm run verify:ci     # CI 模式；注入浏览器必需开关，缺少 Chromium 时用例失败
 *   tsx scripts/verify.ts --help
 *
 * 失败时停在第一个失败的步骤并返回非零退出码。
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { isMainModule, repoRoot, runPnpm } from './lib/execTool.mjs'

export const ROOT = repoRoot

/**
 * `--ci` injects these into every child process so missing browser dependencies
 * (Chromium, React, Playwright) fail instead of silently skipping browser tests.
 */
export const BROWSER_REQUIRED_ENV = {
  COWORKER_BROWSER_TEST_REQUIRED: '1',
  PLATFORM_UI_BROWSER_REQUIRED: '1',
  WEB_BROWSER_TEST_REQUIRED: '1',
} as const

/**
 * Scripts run by `verify` without `--ci`, in order. `--ci` appends `web:test` and
 * the `packages/server/public/` build freshness check (see `webBuildFreshnessStep`).
 */
export const VERIFY_SCRIPTS = [
  'version:check',
  'build',
  'typecheck',
  'lint',
  'format:check',
  'test',
  'conformance',
] as const

/** Name of the CI-only step that verifies a fresh `web:build` changes nothing. */
export const WEB_BUILD_FRESHNESS_STEP = 'web:build-freshness'

/** Steps appended after the local sequence in `--ci` mode, in order. */
export const CI_VERIFY_SCRIPTS = [...VERIFY_SCRIPTS, 'web:test', WEB_BUILD_FRESHNESS_STEP] as const

/** Directory whose committed build output must match a fresh `pnpm run web:build`. */
export const PUBLIC_DIR = 'packages/server/public'

export const USAGE = [
  'Usage: pnpm run verify [--ci]',
  '',
  'Runs the repository checks in order:',
  `  ${VERIFY_SCRIPTS.join(' -> ')}`,
  '',
  'With --ci it also runs, in order:',
  `  web:test -> ${WEB_BUILD_FRESHNESS_STEP}`,
  '',
  'Without --ci, browser test cases may be skipped when Chromium is not installed.',
  'With --ci, every child process gets:',
  '  COWORKER_BROWSER_TEST_REQUIRED=1',
  '  PLATFORM_UI_BROWSER_REQUIRED=1',
  '  WEB_BROWSER_TEST_REQUIRED=1',
  '',
  'Options:',
  '  --ci        require browser test cases (same mode as CI)',
  '  -h, --help  show this help',
].join('\n')

export type VerifyArgs =
  { kind: 'help' } | { kind: 'run'; ci: boolean } | { kind: 'error'; message: string }

export interface VerifyContext {
  root: string
  env: NodeJS.ProcessEnv
  ci: boolean
  log: (line: string) => void
}

export interface VerifyStep {
  name: string
  run: (context: VerifyContext) => number | Promise<number>
}

export interface RunVerifyOptions {
  ci?: boolean
  root?: string
  env?: NodeJS.ProcessEnv
  steps?: readonly VerifyStep[]
  log?: (line: string) => void
  error?: (line: string) => void
}

export function parseVerifyArgs(argv: readonly string[]): VerifyArgs {
  const args = argv[0] === '--' ? argv.slice(1) : argv
  if (args.includes('--help') || args.includes('-h')) return { kind: 'help' }
  let ci = false
  for (const arg of args) {
    if (arg === '--ci') ci = true
    else return { kind: 'error', message: `Unknown argument: ${arg}` }
  }
  return { kind: 'run', ci }
}

export function buildVerifyEnv(
  ci: boolean,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return ci ? { ...baseEnv, ...BROWSER_REQUIRED_ENV } : { ...baseEnv }
}

export function pnpmScriptStep(script: string, name: string = script): VerifyStep {
  return {
    name,
    async run(context) {
      const result = await runPnpm(['run', script], { cwd: context.root, env: context.env })
      return result.code
    },
  }
}

export const VERIFY_STEPS: readonly VerifyStep[] = VERIFY_SCRIPTS.map((script) =>
  pnpmScriptStep(script),
)

/** Runs a command for the build freshness check; injectable for tests. */
export type WebBuildRunner = (
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) => Promise<{ code: number }>

/**
 * Snapshots `packages/server/public/`, runs `pnpm run web:build`, and snapshots it
 * again. A fresh tree is byte-for-byte unchanged; any difference means the
 * committed bundle was stale and was just refreshed by the build.
 */
export function webBuildFreshnessStep(run: WebBuildRunner = runPnpm): VerifyStep {
  return {
    name: WEB_BUILD_FRESHNESS_STEP,
    async run(context) {
      const publicDir = path.join(context.root, PUBLIC_DIR)
      const before = snapshotTree(publicDir)
      const result = await run(['run', 'web:build'], { cwd: context.root, env: context.env })
      if (result.code !== 0) return result.code

      const diff = compareTreeSnapshots(before, snapshotTree(publicDir))
      if (diff.equal) {
        context.log(`verify: ${PUBLIC_DIR} matches a fresh \`pnpm run web:build\``)
        return 0
      }
      context.log(
        `verify: ${PUBLIC_DIR} was stale; web:build refreshed it — review and commit the updated bundle`,
      )
      for (const line of formatTreeDiff(diff)) context.log(line)
      return 1
    },
  }
}

export const CI_VERIFY_STEPS: readonly VerifyStep[] = [
  ...VERIFY_STEPS,
  pnpmScriptStep('web:test'),
  webBuildFreshnessStep(),
]

/** The steps `runVerify` uses for the requested mode. */
export function selectVerifySteps(ci: boolean): readonly VerifyStep[] {
  return ci ? CI_VERIFY_STEPS : VERIFY_STEPS
}

export function formatDuration(durationMs: number): string {
  return durationMs < 1000 ? `${durationMs}ms` : `${(durationMs / 1000).toFixed(1)}s`
}

export async function runVerify(options: RunVerifyOptions = {}): Promise<number> {
  const ci = options.ci ?? false
  const root = options.root ?? ROOT
  const env = buildVerifyEnv(ci, options.env ?? process.env)
  const steps = options.steps ?? selectVerifySteps(ci)
  const log = options.log ?? ((line: string) => console.log(line))
  const error = options.error ?? ((line: string) => console.error(line))
  const startedAt = Date.now()

  log(`verify: ${steps.length} step(s): ${steps.map((step) => step.name).join(' -> ')}`)
  if (ci) {
    log(
      `verify: --ci mode; browser tests are required (${Object.entries(BROWSER_REQUIRED_ENV)
        .map(([name, value]) => `${name}=${value}`)
        .join(', ')})`,
    )
  } else {
    log(
      'verify: without --ci, browser test cases may skip when Chromium is not installed; use `pnpm run verify:ci` to require them.',
    )
  }

  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!
    const position = `[${index + 1}/${steps.length}]`
    log('')
    log(`=== verify ${position} ${step.name} ===`)
    const startedStep = Date.now()
    let code: number
    try {
      code = await step.run({ root, env, ci, log })
    } catch (caught) {
      code = 1
      error(
        `verify: step ${position} "${step.name}" threw: ${caught instanceof Error ? caught.message : String(caught)}`,
      )
    }
    if (code !== 0) {
      const exitCode = Number.isInteger(code) && code > 0 && code <= 255 ? code : 1
      error(
        `verify: FAILED at step ${position} "${step.name}" (exit code ${code}); stopped after ${formatDuration(Date.now() - startedAt)}.`,
      )
      return exitCode
    }
    log(
      `--- verify ${position} ${step.name} passed in ${formatDuration(Date.now() - startedStep)} ---`,
    )
  }

  log('')
  log(`verify: all ${steps.length} step(s) passed in ${formatDuration(Date.now() - startedAt)}.`)
  return 0
}

/**
 * Content snapshot of a directory tree for the Phase 2a `packages/server/public/`
 * freshness check: `relative/posix/path -> sha256(file bytes)`.
 */
export type TreeSnapshot = Record<string, string>

export interface TreeSnapshotDiff {
  equal: boolean
  added: string[]
  removed: string[]
  changed: string[]
}

export function snapshotTree(dir: string): TreeSnapshot {
  const entries: [string, string][] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        const relativePath = path.relative(dir, full).split(path.sep).join('/')
        const digest = createHash('sha256').update(readFileSync(full)).digest('hex')
        entries.push([relativePath, digest])
      }
    }
  }
  if (existsSync(dir)) walk(dir)
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return Object.fromEntries(entries)
}

export function compareTreeSnapshots(before: TreeSnapshot, after: TreeSnapshot): TreeSnapshotDiff {
  const added: string[] = []
  const removed: string[] = []
  const changed: string[] = []
  for (const [file, digest] of Object.entries(after)) {
    if (!Object.hasOwn(before, file)) added.push(file)
    else if (before[file] !== digest) changed.push(file)
  }
  for (const file of Object.keys(before)) {
    if (!Object.hasOwn(after, file)) removed.push(file)
  }
  added.sort()
  removed.sort()
  changed.sort()
  return {
    equal: added.length === 0 && removed.length === 0 && changed.length === 0,
    added,
    removed,
    changed,
  }
}

/** One line per difference, for freshness failure output. */
export function formatTreeDiff(diff: TreeSnapshotDiff): string[] {
  return [
    ...diff.added.map((file) => `  added: ${file}`),
    ...diff.removed.map((file) => `  removed: ${file}`),
    ...diff.changed.map((file) => `  changed: ${file}`),
  ]
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  options: Omit<RunVerifyOptions, 'ci'> = {},
): Promise<number> {
  const parsed = parseVerifyArgs(argv)
  if (parsed.kind === 'help') {
    console.log(USAGE)
    return 0
  }
  if (parsed.kind === 'error') {
    console.error(`${parsed.message}\n\n${USAGE}`)
    return 2
  }
  return runVerify({ ...options, ci: parsed.ci })
}

const isEntrypoint = isMainModule(import.meta.url)
if (isEntrypoint) {
  void main().then(
    (code) => {
      process.exitCode = code
    },
    (error: unknown) => {
      console.error(
        `verify: unexpected failure: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      )
      process.exitCode = 1
    },
  )
}
