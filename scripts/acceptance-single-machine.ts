import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(import.meta.url)
const vitestPackage = require('vitest/package.json') as { bin: { vitest: string } }
const vitest = path.resolve(
  path.dirname(require.resolve('vitest/package.json')),
  vitestPackage.bin.vitest,
)
const usage = `Usage: pnpm run acceptance:single-machine --dsh-node <path> --dsh-bundle <unpacked directory>
       pnpm run acceptance:single-machine --software-only`
const dshCase =
  '^restores two local IM pairings and generated Admin tokens after Host plugin disposal$'

type Mode = { kind: 'software' } | { kind: 'full'; node: string; bundle: string }

export function parseArgs(args: readonly string[]): Mode {
  if (args[0] === '--') args = args.slice(1)
  if (args.length === 1 && args[0] === '--software-only') return { kind: 'software' }
  let node: string | undefined
  let bundle: string | undefined
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]]
    if (!value || value.startsWith('--')) throw new Error(usage)
    if (flag === '--dsh-node' && !node) node = path.resolve(value)
    else if (flag === '--dsh-bundle' && !bundle) bundle = path.resolve(value)
    else throw new Error(usage)
  }
  if (!node || !bundle) throw new Error(usage)
  return { kind: 'full', node, bundle }
}

interface Stage {
  name: string
  tests: string[]
  nameFilter?: string
}

const software: Stage[] = [
  {
    name: 'Web UI and real loopback OIDC',
    tests: ['accounts', 'chat', 'collaboration', 'shell', 'web-sign-in', 'web-oidc'].map(
      (spec) => `packages/platform-ui/test/browser/${spec}.browser.test.ts`,
    ),
  },
  {
    name: 'DSH / CoWorker node interoperability',
    tests: ['packages/dsh-plugin/test/roomsInterop.test.ts'],
  },
  {
    name: 'DSH voice UI and loopback WebRTC delivery',
    tests: [
      'packages/dsh-plugin/test/voice-persistence.browser.test.ts',
      'packages/dsh-plugin/test/voice-loopback.browser.test.ts',
    ],
  },
]
const standalone: Stage = {
  name: 'DSH standalone package, two isolated instances',
  tests: ['packages/dsh-plugin/test/workbench.test.ts'],
  nameFilter: dshCase,
}

interface Report {
  success?: boolean
  testResults?: {
    name?: string
    assertionResults?: { fullName?: string; status?: string }[]
  }[]
}

export function passedCount(report: Report, stage: Stage): number {
  if (!report.success || !Array.isArray(report.testResults))
    throw new Error('Vitest did not report success')
  const filter = stage.nameFilter ? new RegExp(stage.nameFilter) : undefined
  let passed = 0
  for (const test of stage.tests) {
    const matched = report.testResults
      .filter((file) => file.name?.replaceAll('\\', '/').endsWith(`/${test}`))
      .flatMap((file) => file.assertionResults ?? [])
      .filter((result) => !filter || filter.test(result.fullName ?? ''))
    if (
      !matched.length ||
      (filter && matched.length !== 1) ||
      matched.some(({ status }) => status !== 'passed')
    ) {
      throw new Error(`Required acceptance tests did not all run and pass: ${test}`)
    }
    passed += matched.length
  }
  return passed
}

async function ensureFile(file: string) {
  if (!(await stat(file).catch(() => null))?.isFile())
    throw new Error(`Required file not found: ${file}`)
}

async function runStage(stage: Stage, reportFile: string, mode: Mode | undefined): Promise<number> {
  const env = {
    ...process.env,
    COWORKER_IGNORE_DOTENV: '1',
    PLATFORM_UI_BROWSER_REQUIRED: '1',
    COWORKER_SINGLE_MACHINE_REQUIRED: '1',
  } as NodeJS.ProcessEnv
  delete env['COWORKER_DSH_LOCAL_ENTRY']
  delete env['COWORKER_DSH_TEST_BUNDLE']
  const node = mode?.kind === 'full' ? mode.node : process.execPath
  if (mode?.kind === 'full') env['COWORKER_DSH_TEST_BUNDLE'] = mode.bundle
  const args = [
    vitest,
    'run',
    ...stage.tests,
    '--maxWorkers=2',
    '--reporter=default',
    '--reporter=json',
    '--outputFile.json',
    reportFile,
    ...(stage.nameFilter ? ['-t', stage.nameFilter] : []),
  ]
  await new Promise<void>((resolve, reject) => {
    const child = spawn(node, args, { cwd: root, env, stdio: 'inherit', shell: false })
    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`Vitest exited with ${signal ?? code}`))
    })
  })
  return passedCount(JSON.parse(await readFile(reportFile, 'utf8')) as Report, stage)
}

async function main(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(usage)
    return 0
  }
  // These paths are executable input. Never discover them from an existing DSH profile.
  const mode = parseArgs(args)
  if (mode.kind === 'full') {
    await ensureFile(mode.node)
    await ensureFile(path.join(mode.bundle, 'dist', 'index.js'))
    await ensureFile(path.join(mode.bundle, 'runtime', 'dist', 'cli.js'))
    await ensureFile(path.join(mode.bundle, 'runtime', 'coworker-runtime.json'))
  }
  const folder = await mkdtemp(path.join(tmpdir(), 'cw-single-machine-'))
  const results: string[] = []
  let failed = false
  const start = performance.now()
  try {
    for (const [i, stage] of [...software, standalone].entries()) {
      if (stage === standalone && mode.kind === 'software') {
        results.push(`NOT RUN  ${stage.name} (--software-only)`)
        continue
      }
      const began = performance.now()
      console.log(`\n=== ${stage.name} ===`)
      try {
        const count = await runStage(
          stage,
          path.join(folder, `${i}.json`),
          stage === standalone ? mode : undefined,
        )
        results.push(
          `PASS     ${stage.name}: ${count} tests (${((performance.now() - began) / 1000).toFixed(1)}s)`,
        )
      } catch (error) {
        failed = true
        results.push(
          `FAIL     ${stage.name}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
  console.log(
    `\nSingle-machine acceptance (${((performance.now() - start) / 1000).toFixed(1)}s)\n${results.join('\n')}`,
  )
  console.log(
    'NOT RUN  Real DSH GUI, physical media device permissions, external IdP and public NAT/TURN',
  )
  return failed ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    },
  )
}
