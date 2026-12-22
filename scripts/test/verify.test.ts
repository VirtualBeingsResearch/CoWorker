import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BROWSER_REQUIRED_ENV,
  CI_VERIFY_SCRIPTS,
  CI_VERIFY_STEPS,
  PUBLIC_DIR,
  VERIFY_SCRIPTS,
  VERIFY_STEPS,
  WEB_BUILD_FRESHNESS_STEP,
  buildVerifyEnv,
  compareTreeSnapshots,
  formatTreeDiff,
  main,
  parseVerifyArgs,
  runVerify,
  selectVerifySteps,
  snapshotTree,
  webBuildFreshnessStep,
} from '../verify.js'
import type { VerifyContext, VerifyStep } from '../verify.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function writeFile(root: string, relativePath: string, content: string): void {
  const full = path.join(root, relativePath)
  mkdirSync(path.dirname(full), { recursive: true })
  writeFileSync(full, content, 'utf8')
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

describe('scripts/verify.ts arguments', () => {
  it('defaults to local mode and accepts --ci (with or without a leading --)', () => {
    expect(parseVerifyArgs([])).toEqual({ kind: 'run', ci: false })
    expect(parseVerifyArgs(['--ci'])).toEqual({ kind: 'run', ci: true })
    expect(parseVerifyArgs(['--', '--ci'])).toEqual({ kind: 'run', ci: true })
  })

  it('shows help', () => {
    expect(parseVerifyArgs(['--help'])).toEqual({ kind: 'help' })
    expect(parseVerifyArgs(['-h'])).toEqual({ kind: 'help' })
    expect(parseVerifyArgs(['--ci', '--help'])).toEqual({ kind: 'help' })
  })

  it('rejects unknown arguments', () => {
    expect(parseVerifyArgs(['--bogus'])).toEqual({
      kind: 'error',
      message: 'Unknown argument: --bogus',
    })
    expect(parseVerifyArgs(['--ci', 'extra'])).toEqual({
      kind: 'error',
      message: 'Unknown argument: extra',
    })
  })

  it('runs the Phase 1 steps in the documented order', () => {
    expect(VERIFY_SCRIPTS).toEqual([
      'version:check',
      'build',
      'typecheck',
      'lint',
      'format:check',
      'test',
      'conformance',
    ])
    expect(VERIFY_STEPS.map((step) => step.name)).toEqual([...VERIFY_SCRIPTS])
  })

  it('appends web:test and the web build freshness check only in --ci mode', () => {
    expect(CI_VERIFY_SCRIPTS).toEqual([...VERIFY_SCRIPTS, 'web:test', WEB_BUILD_FRESHNESS_STEP])
    expect(WEB_BUILD_FRESHNESS_STEP).toBe('web:build-freshness')
    expect(CI_VERIFY_STEPS.map((step) => step.name)).toEqual([...CI_VERIFY_SCRIPTS])

    expect(selectVerifySteps(false).map((step) => step.name)).toEqual([...VERIFY_SCRIPTS])
    expect(selectVerifySteps(true).map((step) => step.name)).toEqual([
      ...VERIFY_SCRIPTS,
      'web:test',
      'web:build-freshness',
    ])
  })
})

describe('scripts/verify.ts environment', () => {
  it('injects all browser-required switches only in --ci mode', () => {
    const base = { PATH: 'x', COWORKER_BROWSER_TEST_REQUIRED: '0' }

    const local = buildVerifyEnv(false, base)
    expect(local).toEqual(base)
    expect(local).not.toBe(base)
    expect(Object.hasOwn(local, 'PLATFORM_UI_BROWSER_REQUIRED')).toBe(false)
    expect(Object.hasOwn(local, 'WEB_BROWSER_TEST_REQUIRED')).toBe(false)

    const ci = buildVerifyEnv(true, base)
    expect(ci.PLATFORM_UI_BROWSER_REQUIRED).toBe('1')
    expect(ci.COWORKER_BROWSER_TEST_REQUIRED).toBe('1')
    expect(ci.WEB_BROWSER_TEST_REQUIRED).toBe('1')
    expect(ci.PATH).toBe('x')
    expect(base.COWORKER_BROWSER_TEST_REQUIRED).toBe('0')
    expect(BROWSER_REQUIRED_ENV).toEqual({
      COWORKER_BROWSER_TEST_REQUIRED: '1',
      PLATFORM_UI_BROWSER_REQUIRED: '1',
      WEB_BROWSER_TEST_REQUIRED: '1',
    })
  })

  it('passes the CI switches to every step without leaking them in local mode', async () => {
    const seenEnvs: NodeJS.ProcessEnv[] = []
    const steps: VerifyStep[] = ['one', 'two'].map((name) => ({
      name,
      run: (context) => {
        seenEnvs.push(context.env)
        return 0
      },
    }))

    const localLogs: string[] = []
    await expect(
      runVerify({
        steps,
        env: { BASE: '1' },
        log: (line) => localLogs.push(line),
        error: () => {},
      }),
    ).resolves.toBe(0)
    expect(seenEnvs).toHaveLength(2)
    expect(seenEnvs.every((env) => env.BASE === '1')).toBe(true)
    expect(seenEnvs.some((env) => Object.hasOwn(env, 'COWORKER_BROWSER_TEST_REQUIRED'))).toBe(false)
    expect(seenEnvs.some((env) => Object.hasOwn(env, 'PLATFORM_UI_BROWSER_REQUIRED'))).toBe(false)
    expect(seenEnvs.some((env) => Object.hasOwn(env, 'WEB_BROWSER_TEST_REQUIRED'))).toBe(false)
    expect(localLogs.join('\n')).toContain('may skip when Chromium is not installed')

    seenEnvs.length = 0
    const ciLogs: string[] = []
    await expect(
      runVerify({
        ci: true,
        steps,
        env: { BASE: '1' },
        log: (line) => ciLogs.push(line),
        error: () => {},
      }),
    ).resolves.toBe(0)
    expect(seenEnvs).toHaveLength(2)
    for (const env of seenEnvs) {
      expect(env.BASE).toBe('1')
      expect(env.COWORKER_BROWSER_TEST_REQUIRED).toBe('1')
      expect(env.PLATFORM_UI_BROWSER_REQUIRED).toBe('1')
      expect(env.WEB_BROWSER_TEST_REQUIRED).toBe('1')
    }
    expect(ciLogs.join('\n')).toContain('--ci mode; browser tests are required')
  })
})

describe('scripts/verify.ts execution', () => {
  it('runs all steps in order, logs headers, and reports success', async () => {
    const seen: string[] = []
    const lines: string[] = []
    const steps: VerifyStep[] = ['version:check', 'build', 'typecheck'].map((name) => ({
      name,
      run: (context) => {
        seen.push(name)
        expect(typeof context.log).toBe('function')
        expect(context.ci).toBe(false)
        expect(context.root.length).toBeGreaterThan(0)
        return 0
      },
    }))

    const code = await runVerify({
      steps,
      log: (line) => lines.push(line),
      error: (line) => lines.push(line),
    })

    expect(code).toBe(0)
    expect(seen).toEqual(['version:check', 'build', 'typecheck'])
    const output = lines.join('\n')
    expect(output).toContain('=== verify [1/3] version:check ===')
    expect(output).toContain('=== verify [2/3] build ===')
    expect(output).toContain('=== verify [3/3] typecheck ===')
    expect(output).toContain('all 3 step(s) passed')
  })

  it('stops at the first failing step and identifies it', async () => {
    const ran: string[] = []
    const lines: string[] = []
    const steps: VerifyStep[] = [
      {
        name: 'first',
        run: () => {
          ran.push('first')
          return 0
        },
      },
      {
        name: 'second',
        run: () => {
          ran.push('second')
          return 3
        },
      },
      {
        name: 'third',
        run: () => {
          ran.push('third')
          return 0
        },
      },
    ]

    const code = await runVerify({
      steps,
      log: (line) => lines.push(line),
      error: (line) => lines.push(line),
    })

    expect(code).toBe(3)
    expect(ran).toEqual(['first', 'second'])
    const output = lines.join('\n')
    expect(output).toContain('FAILED at step [2/3] "second" (exit code 3)')
    expect(output).not.toContain('=== verify [3/3]')
    expect(output).not.toContain('all 3 step(s) passed')
  })

  it('treats a throwing step as a failure and stops', async () => {
    const ran: string[] = []
    const lines: string[] = []
    const steps: VerifyStep[] = [
      {
        name: 'boom',
        run: () => {
          throw new Error('kaboom')
        },
      },
      {
        name: 'later',
        run: () => {
          ran.push('later')
          return 0
        },
      },
    ]

    const code = await runVerify({
      steps,
      log: (line) => lines.push(line),
      error: (line) => lines.push(line),
    })

    expect(code).toBe(1)
    expect(ran).toEqual([])
    const output = lines.join('\n')
    expect(output).toContain('kaboom')
    expect(output).toContain('FAILED at step [1/2] "boom"')
  })

  it('shows help and rejects unknown arguments without running checks', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(main(['--help'])).resolves.toBe(0)
      expect(logSpy.mock.calls.flat().join('\n')).toContain('Usage: pnpm run verify [--ci]')

      await expect(main(['--bogus'])).resolves.toBe(2)
      expect(errorSpy.mock.calls.flat().join('\n')).toContain('Unknown argument: --bogus')
    } finally {
      logSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })
})

describe('scripts/verify.ts tree snapshots (for the web freshness check)', () => {
  it('hashes every file and detects added, removed and changed files', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-verify-snapshot-'))
    tempDirs.push(dir)
    const indexV1 = '<html>v1</html>'
    const appJs = 'console.log(1)\n'
    writeFile(dir, 'index.html', indexV1)
    writeFile(dir, 'assets/app.js', appJs)
    mkdirSync(path.join(dir, 'empty'), { recursive: true })

    const before = snapshotTree(dir)
    expect(before).toEqual({
      'assets/app.js': sha256(appJs),
      'index.html': sha256(indexV1),
    })
    expect(Object.keys(before)).toEqual(['assets/app.js', 'index.html'])
    expect(compareTreeSnapshots(before, snapshotTree(dir))).toEqual({
      equal: true,
      added: [],
      removed: [],
      changed: [],
    })
    expect(formatTreeDiff(compareTreeSnapshots(before, snapshotTree(dir)))).toEqual([])

    writeFile(dir, 'index.html', '<html>v2</html>')
    writeFile(dir, 'assets/new.css', 'body{}')
    rmSync(path.join(dir, 'assets/app.js'))

    const diff = compareTreeSnapshots(before, snapshotTree(dir))
    expect(diff).toEqual({
      equal: false,
      added: ['assets/new.css'],
      removed: ['assets/app.js'],
      changed: ['index.html'],
    })
    expect(formatTreeDiff(diff)).toEqual([
      '  added: assets/new.css',
      '  removed: assets/app.js',
      '  changed: index.html',
    ])
  })

  it('treats a missing snapshot directory as empty', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-verify-snapshot-missing-'))
    tempDirs.push(dir)
    const missing = path.join(dir, 'does-not-exist')

    expect(snapshotTree(missing)).toEqual({})
    expect(compareTreeSnapshots({}, snapshotTree(missing))).toEqual({
      equal: true,
      added: [],
      removed: [],
      changed: [],
    })
  })
})

describe('scripts/verify.ts web build freshness step', () => {
  function makeRoot(): string {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-verify-freshness-'))
    tempDirs.push(root)
    return root
  }

  function context(root: string, logs: string[]): VerifyContext {
    return {
      root,
      env: { WEB_BROWSER_TEST_REQUIRED: '1' },
      ci: true,
      log: (line) => logs.push(line),
    }
  }

  it('passes when web:build leaves packages/server/public unchanged', async () => {
    const root = makeRoot()
    writeFile(root, `${PUBLIC_DIR}/index.html`, '<html>v1</html>')
    writeFile(root, `${PUBLIC_DIR}/assets/app.js`, 'console.log(1)\n')
    const calls: Array<{ args: string[]; cwd: string; env: NodeJS.ProcessEnv }> = []
    const logs: string[] = []

    const code = await webBuildFreshnessStep(async (args, options) => {
      calls.push({ args, cwd: options.cwd, env: options.env })
      return { code: 0 }
    }).run(context(root, logs))

    expect(code).toBe(0)
    expect(calls).toEqual([
      { args: ['run', 'web:build'], cwd: root, env: { WEB_BROWSER_TEST_REQUIRED: '1' } },
    ])
    expect(logs.join('\n')).toContain(`${PUBLIC_DIR} matches a fresh \`pnpm run web:build\``)
    expect(logs.join('\n')).not.toContain('stale')
  })

  it('fails and lists added, removed, and changed files when the committed bundle was stale', async () => {
    const root = makeRoot()
    writeFile(root, `${PUBLIC_DIR}/index.html`, '<html>v1</html>')
    writeFile(root, `${PUBLIC_DIR}/assets/app.js`, 'console.log(1)\n')
    writeFile(root, `${PUBLIC_DIR}/assets/old.css`, 'old {}\n')
    const logs: string[] = []

    const code = await webBuildFreshnessStep(async () => {
      writeFile(root, `${PUBLIC_DIR}/index.html`, '<html>v2</html>')
      writeFile(root, `${PUBLIC_DIR}/assets/new.js`, 'new\n')
      rmSync(path.join(root, PUBLIC_DIR, 'assets/old.css'))
      return { code: 0 }
    }).run(context(root, logs))

    expect(code).toBe(1)
    const output = logs.join('\n')
    expect(output).toContain(
      `${PUBLIC_DIR} was stale; web:build refreshed it — review and commit the updated bundle`,
    )
    expect(output).toContain('  added: assets/new.js')
    expect(output).toContain('  removed: assets/old.css')
    expect(output).toContain('  changed: index.html')
  })

  it('propagates a failing web:build without claiming the bundle is fresh or stale', async () => {
    const root = makeRoot()
    writeFile(root, `${PUBLIC_DIR}/index.html`, '<html>v1</html>')
    const logs: string[] = []

    const code = await webBuildFreshnessStep(async () => ({ code: 7 })).run(context(root, logs))

    expect(code).toBe(7)
    expect(logs).toEqual([])
  })

  it('runs as the final --ci step after web:test', async () => {
    expect(CI_VERIFY_STEPS.at(-2)?.name).toBe('web:test')
    expect(CI_VERIFY_STEPS.at(-1)?.name).toBe(WEB_BUILD_FRESHNESS_STEP)
  })
})
