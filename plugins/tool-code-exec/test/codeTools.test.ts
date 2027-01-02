import { spawnSync } from 'node:child_process'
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
import { tr as trCore, withLocale } from '@coworker/i18n'
import { trCodeExec as tr } from '../src/i18n.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  InboxWatcher,
  type Tool,
  ToolRegistry,
  type ToolContext,
  type ToolExecuteOutput,
} from '@coworker/core'
import { CodeJobRunner, createCodeTools } from '../src/index.js'

function text(out: unknown): string {
  return typeof out === 'string' ? out : String((out as { content: string }).content)
}

function isError(out: unknown): boolean {
  return typeof out === 'string' ? false : (out as { is_error?: boolean }).is_error === true
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** A localized line whose timing-dependent `elapsed` value is relaxed to any number. */
function elapsedLine(template: string, fields: Record<string, string>): RegExp {
  const literal = escapeRegExp(tr(template, { ...fields, elapsed: 'ELAPSED' }))
  return new RegExp(`^${literal.replace('ELAPSED', '\\d+\\.\\d')}`)
}

function jobId(out: unknown): string {
  const id = /job_id=([0-9a-f]+)/.exec(text(out))?.[1]
  expect(id).toMatch(/^[0-9a-f]{8}$/)
  return id!
}

const SLOW_CODE = 'setTimeout(() => console.log("never"), 30000)'
const LONG_JOB = "setTimeout(() => console.log('late output'), 1500)"
const dirs: string[] = []
const runners: CodeJobRunner[] = []

function makeRunner(options: ConstructorParameters<typeof CodeJobRunner>[0] = {}) {
  const runner = new CodeJobRunner(options)
  runners.push(runner)
  return runner
}

/** A tool whose tool context may be omitted, so tests can call `execute(args)`. */
type TestTool = Omit<Tool, 'execute'> & {
  execute(args: Record<string, unknown>, context?: ToolContext): Promise<ToolExecuteOutput>
}

function withDefaultContext(tool: Tool): TestTool {
  return {
    ...tool,
    execute: (args, context = {}) => tool.execute(args, context),
  }
}

function makeTools(
  runner: CodeJobRunner,
  options: {
    inbox?: InboxWatcher | null
    cwd?: string
    /** Short only for jobs that must outlive the quick wait. */
    quickWaitMs?: number
    allowBlock?: boolean
  } = {},
) {
  const [executeCode, getCodeResult, killCodeJob] = createCodeTools(runner, options.cwd, {
    inbox: options.inbox ?? null,
    quickWaitMs: options.quickWaitMs ?? 8_000,
    allowBlock: options.allowBlock,
  })
  return {
    executeCode: withDefaultContext(executeCode!),
    getCodeResult: withDefaultContext(getCodeResult!),
    killCodeJob: withDefaultContext(killCodeJob!),
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  while (runners.length > 0) runners.pop()?.killAll()
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('execute_code output limits (T3)', () => {
  it('returns the job snapshot as JSON for a quick job', async () => {
    const { executeCode } = makeTools(makeRunner())
    const out = await executeCode.execute({
      language: 'node',
      code: 'console.log(21 * 2)',
      timeout_seconds: 10,
    })
    const snap = JSON.parse(text(out)) as {
      status: string
      exit_code: number
      stdout: string
      stderr: string
    }
    expect(snap).toMatchObject({ status: 'done', exit_code: 0, stderr: '' })
    expect(snap.stdout.trim()).toBe('42')
    expect(isError(out)).toBe(false)
  })

  it('cuts direct output to output_limit characters and points at get_code_result', async () => {
    const { executeCode } = makeTools(makeRunner())
    const out = await executeCode.execute({
      language: 'node',
      code: "process.stdout.write('x'.repeat(500))",
      output_limit: 100,
    })
    const result = JSON.parse(text(out)) as {
      stdout: string
      truncated?: boolean
      notice?: string
      job_id: string
    }
    expect(result.truncated).toBe(true)
    expect(result.stdout).toHaveLength(100)
    expect(result.notice).toContain(`get_code_result('${result.job_id}', offset=100)`)
    expect(isError(out)).toBe(false)

    // Default limit is 3000 characters; an explicit 0 asks for the hard maximum.
    const code = "process.stdout.write('y'.repeat(4000))"
    const defaulted = JSON.parse(text(await executeCode.execute({ language: 'node', code }))) as {
      stdout: string
      truncated?: boolean
      notice?: string
    }
    expect(defaulted.stdout).toHaveLength(3000)
    expect(defaulted.notice).toContain('offset=3000')
    const everything = JSON.parse(
      text(await executeCode.execute({ language: 'node', code, output_limit: 0 })),
    ) as { stdout: string }
    expect(everything.stdout).toHaveLength(4000)
  })

  it('splits a truncated page back into stdout and stderr', async () => {
    const { executeCode } = makeTools(makeRunner())
    const out = await executeCode.execute({
      language: 'node',
      code: "console.log('out'); console.error('err')",
      output_limit: 17,
    })
    const result = JSON.parse(text(out)) as {
      stdout: string
      stderr: string
      truncated?: boolean
    }
    // "out\n\n[stderr]\nerr" is 17 characters; only the trailing newline is cut.
    expect(result).toMatchObject({ stdout: 'out\n', stderr: 'err', truncated: true })
  })
})

describe('execute_code timeouts (T3)', () => {
  it('uses the hard timeout when no timeout is given and accepts timeout as an alias', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const runner = makeRunner()
    const { executeCode } = makeTools(runner, { quickWaitMs: 300 })
    const code = "setTimeout(() => console.log('late'), 20000)"

    await executeCode.execute({ language: 'node', code })
    // Previously a missing timeout meant 30 seconds; now the job may run to the hard timeout.
    expect(setTimeoutSpy.mock.calls.map((call) => call[1])).toContain(runner.hardTimeoutMs)

    await executeCode.execute({ language: 'node', code, timeout: 2 })
    expect(setTimeoutSpy.mock.calls.map((call) => call[1])).toContain(2_000)

    await executeCode.execute({ language: 'node', code, timeout_seconds: 3 })
    expect(setTimeoutSpy.mock.calls.map((call) => call[1])).toContain(3_000)
  })

  it('marks a timed-out job as an error while still returning its output', async () => {
    // The hard timeout lands inside the quick wait, so the timeout is returned directly.
    const runner = makeRunner({ hardTimeoutMs: 1_200 })
    const registry = new ToolRegistry()
    for (const tool of createCodeTools(runner, undefined, { quickWaitMs: 8_000 })) {
      registry.register(tool)
    }

    const result = await registry.invoke(
      'tc1',
      'execute_code',
      { language: 'node', code: "console.log('started'); " + SLOW_CODE },
      {},
    )
    expect(result.is_error).toBe(true)
    const snap = JSON.parse(result.content) as { status: string; stdout: string }
    expect(snap.status).toBe('timed_out')
    expect(snap.stdout).toContain('started')
  })
})

describe('background code jobs report through the inbox (T3)', () => {
  it('hands back a job id for a long job and pushes a code_job event when it finishes', async () => {
    const runner = makeRunner()
    const inbox = new InboxWatcher()
    const { executeCode } = makeTools(runner, { inbox, quickWaitMs: 300 })

    const started = text(await executeCode.execute({ language: 'node', code: LONG_JOB }))
    const id = jobId(started)
    expect(started).toBe(
      tr('tool_result.code.running', {
        id,
        timeout: runner.hardTimeoutMs / 1000,
        cwd: process.cwd(),
        environment: `node=${process.execPath}`,
      }),
    )
    expect(inbox.size).toBe(0)

    await runner.whenDone(id)
    const events = inbox.getPending()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ participant_id: 'code_job', source: 'code_job' })
    expect(events[0]?.content).toMatch(
      elapsedLine('tool_result.code.completed', { id, status: 'done' }),
    )
    expect(events[0]?.content).toContain('late output')
  })

  it('tells the model to poll when no inbox is wired in', async () => {
    const { executeCode } = makeTools(makeRunner(), { quickWaitMs: 300 })
    const started = text(await executeCode.execute({ language: 'node', code: SLOW_CODE }))
    const id = jobId(started)
    expect(started).toBe(
      tr('tool_result.code.running_no_notify', {
        id,
        timeout: 300,
        cwd: process.cwd(),
        environment: `node=${process.execPath}`,
      }),
    )
    expect(started).not.toContain(tr('tool_result.code.poll_hint'))
  })

  it('truncates a huge completion notice and composes it in the starting locale', async () => {
    const runner = makeRunner()
    const inbox = new InboxWatcher()
    const { executeCode } = makeTools(runner, { inbox, quickWaitMs: 300 })

    const started = await withLocale('en', () =>
      executeCode.execute({
        language: 'node',
        code: "setTimeout(() => process.stdout.write('z'.repeat(5000)), 1500)",
      }),
    )
    const id = jobId(started)
    await runner.whenDone(id)
    const content = inbox.getPending()[0]?.content ?? ''
    expect(content).toMatch(
      withLocale('en', () => elapsedLine('tool_result.code.completed', { id, status: 'done' })),
    )
    // The two locales really differ, so the English match above is meaningful.
    expect(content).not.toMatch(elapsedLine('tool_result.code.completed', { id, status: 'done' }))
    expect(content).toContain(
      withLocale('en', () => tr('tool_result.code.truncated', { notice: '' })),
    )
    expect(content).toContain(`get_code_result('${id}', offset=3000)`)
    expect(content.match(/z/g)).toHaveLength(3000)
  })

  it('drops a queued completion notice once the result is read, but not when merely polled', async () => {
    const runner = makeRunner()
    const inbox = new InboxWatcher()
    const { executeCode, getCodeResult } = makeTools(runner, { inbox, quickWaitMs: 300 })

    const id = jobId(await executeCode.execute({ language: 'node', code: LONG_JOB }))

    // Polling a running job keeps the announcement.
    const polled = text(await getCodeResult.execute({ job_id: id }))
    expect(polled).toContain('[running]')
    expect(polled).toContain(tr('tool_result.code.poll_hint'))

    await runner.whenDone(id)
    expect(inbox.size).toBe(1)

    await getCodeResult.execute({ job_id: id })
    expect(inbox.size).toBe(0)
  })
})

describe('get_code_result paging (T3)', () => {
  it('pages through long output with offset/limit and reports unknown jobs', async () => {
    const runner = makeRunner()
    const { executeCode, getCodeResult } = makeTools(runner)
    const out = text(
      await executeCode.execute({
        language: 'node',
        code: "process.stdout.write('a'.repeat(5000))",
        output_limit: 0,
      }),
    )
    const id = (JSON.parse(out) as { job_id: string }).job_id

    const first = text(await getCodeResult.execute({ job_id: id }))
    expect(first).toContain(`[done] elapsed=`)
    expect(first).toContain(`job_id=${id}`)
    expect(first).toContain(trCore('pagination.next', { offset: 3000 }))
    expect(first.split('\n').at(-1)).toHaveLength(3000)
    expect(first).not.toContain(tr('tool_result.code.poll_hint'))

    const rest = text(await getCodeResult.execute({ job_id: id, offset: 3000 }))
    expect(rest).toContain(trCore('pagination.end'))
    expect(rest.split('\n').at(-1)).toHaveLength(2000)

    const bigPage = text(await getCodeResult.execute({ job_id: id, limit: 0 }))
    expect(bigPage.split('\n').at(-1)).toHaveLength(5000)
    expect(bigPage).not.toContain(trCore('pagination.next', { offset: 5000 }))

    const missing = await getCodeResult.execute({ job_id: 'ghost' })
    expect(text(missing)).toBe(tr('tool_result.code.missing', { id: 'ghost' }))
    expect(isError(missing)).toBe(true)
  })
})

describe('kill_code_job and job retention (T3)', () => {
  it('refuses to report a finished job as killed', async () => {
    const runner = makeRunner()
    const quick = makeTools(runner)
    const longJobs = makeTools(runner, { quickWaitMs: 300 })
    const done = JSON.parse(
      text(await quick.executeCode.execute({ language: 'node', code: 'console.log("ok")' })),
    ) as { job_id: string }

    expect(text(await longJobs.killCodeJob.execute({ job_id: done.job_id }))).toBe(
      tr('tool_result.code.already', { id: done.job_id, status: 'done' }),
    )
    const missing = await longJobs.killCodeJob.execute({ job_id: 'ghost' })
    expect(text(missing)).toBe(tr('tool_result.code.missing', { id: 'ghost' }))
    expect(isError(missing)).toBe(true)

    const running = jobId(await longJobs.executeCode.execute({ language: 'node', code: SLOW_CODE }))
    const killed = await longJobs.killCodeJob.execute({ job_id: running })
    expect(text(killed)).toMatch(elapsedLine('tool_result.code.killed', { id: running }))
    expect(isError(killed)).toBe(false)
    await runner.whenDone(running)
    expect(runner.snapshot(running)?.status).toBe('killed')
  })

  it('forgets finished jobs after the TTL but keeps running ones', async () => {
    const runner = makeRunner({ jobTtlMs: 900, cleanupIntervalMs: 20 })
    const quick = makeTools(runner)
    const longJobs = makeTools(runner, { quickWaitMs: 300 })
    const finished = JSON.parse(
      text(await quick.executeCode.execute({ language: 'node', code: 'console.log("quick")' })),
    ) as { job_id: string }
    const longRunning = jobId(
      await longJobs.executeCode.execute({ language: 'node', code: SLOW_CODE }),
    )

    expect(runner.snapshot(finished.job_id)).not.toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect(runner.snapshot(finished.job_id)).toBeNull()
    expect(runner.snapshot(longRunning)?.status).toBe('running')

    // Direct control over the expiry sweep for callers that need it.
    expect(runner.purgeExpired(Date.now() + 10 * 60_000)).toBe(0)
  })
})

describe('execute_code working directory (T3)', () => {
  it('runs in cwd, resolved against the workspace, and defaults to it', async () => {
    // A job reports `process.cwd()`, which the operating system has resolved;
    // `os.tmpdir()` is a symbolic link on macOS.
    const workspace = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'coworker-code-cwd-')))
    dirs.push(workspace)
    mkdirSync(path.join(workspace, 'sub', 'inner'), { recursive: true })
    const { executeCode } = makeTools(makeRunner(), { cwd: workspace })

    await executeCode.execute({
      language: 'node',
      code: "require('node:fs').writeFileSync('where.txt', process.cwd())",
      cwd: 'sub/inner',
    })
    expect(readFileSync(path.join(workspace, 'sub', 'inner', 'where.txt'), 'utf8')).toBe(
      path.join(workspace, 'sub', 'inner'),
    )

    await executeCode.execute({
      language: 'node',
      code: "require('node:fs').writeFileSync('default.txt', 'ok')",
    })
    expect(existsSync(path.join(workspace, 'default.txt'))).toBe(true)

    await expect(
      executeCode.execute({ language: 'node', code: 'console.log(1)', cwd: 'nowhere' }),
    ).rejects.toThrow(tr('tool_result.code.missing_cwd', { path: 'nowhere' }))
  })
})

// Whether an interpreter the runner finds on this machine really starts.
const hasPython =
  spawnSync(new CodeJobRunner({ pythonCwd: os.tmpdir() }).python, ['--version'], {
    stdio: 'ignore',
    timeout: 10_000,
  }).status === 0

describe('execute_code output chunks (T3)', () => {
  it('keeps a character whole that arrives split across two chunks', async () => {
    const runner = makeRunner()
    const expected = '中'.repeat(100_000)
    const id = runner.start({
      language: 'node',
      code: "process.stdout.write('中'.repeat(100000)); process.stderr.write('中'.repeat(100000))",
    })
    const snapshot = await runner.whenDone(id)
    expect(snapshot?.stdout).toBe(expected)
    expect(snapshot?.stderr).toBe(expected)
  })
})

describe('execute_code Python interpreter (T3)', () => {
  it('resolves the interpreter from COWORKER_PYTHON, then the venv of the runner root', () => {
    const workspace = mkdtempSync(path.join(os.tmpdir(), 'coworker-code-python-'))
    dirs.push(workspace)
    const venvPython = path.join(
      workspace,
      '.venv',
      process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
    )
    mkdirSync(path.dirname(venvPython), { recursive: true })
    writeFileSync(venvPython, '')

    expect(makeRunner({ pythonCwd: workspace }).python).toBe(venvPython)
    vi.stubEnv('COWORKER_PYTHON', '/custom/python')
    expect(makeRunner({ pythonCwd: workspace }).python).toBe('/custom/python')
  })

  it('starts Python jobs with the resolved interpreter', async () => {
    const missing = path.join(os.tmpdir(), 'definitely-missing-python', 'python')
    vi.stubEnv('COWORKER_PYTHON', missing)
    const { executeCode } = makeTools(makeRunner())
    const out = await executeCode.execute({ language: 'python', code: 'print(1)' })
    expect(isError(out)).toBe(true)
    expect((JSON.parse(text(out)) as { stderr: string }).stderr).toContain(
      `spawn ${missing} ENOENT`,
    )
  })

  it.skipIf(!hasPython)('runs Python jobs with the interpreter it resolved', async () => {
    const { executeCode } = makeTools(makeRunner({ pythonCwd: os.tmpdir() }), {
      cwd: os.tmpdir(),
    })
    const snap = JSON.parse(
      text(await executeCode.execute({ language: 'python', code: 'print(6 * 7)' })),
    ) as { status: string; exit_code: number; stdout: string }
    expect(snap).toMatchObject({ status: 'done', exit_code: 0 })
    expect(snap.stdout.trim()).toBe('42')
  })

  it.skipIf(!hasPython)(
    'names the resolved interpreter in the notice for a running job',
    async () => {
      const runner = makeRunner({ pythonCwd: os.tmpdir() })
      const { executeCode } = makeTools(runner, { cwd: os.tmpdir(), quickWaitMs: 300 })
      const started = text(
        await executeCode.execute({
          language: 'python',
          code: "import time; print('from python'); time.sleep(1.5)",
        }),
      )
      const id = jobId(started)
      expect(started).toContain(`python=${runner.python}`)
      expect((await runner.whenDone(id))?.stdout.trim()).toBe('from python')
    },
  )

  it.skipIf(!hasPython)('has Python jobs write UTF-8 whatever the system encoding', async () => {
    // Empty values leave Python with its locale default, as on a machine that
    // sets neither variable: a Chinese Windows then writes GBK.
    vi.stubEnv('PYTHONUTF8', '')
    vi.stubEnv('PYTHONIOENCODING', '')
    const { executeCode } = makeTools(makeRunner({ pythonCwd: os.tmpdir() }), {
      cwd: os.tmpdir(),
    })
    const snap = JSON.parse(
      text(
        await executeCode.execute({
          language: 'python',
          code: "import sys; print('你好'); sys.stderr.write('错误')",
        }),
      ),
    ) as { stdout: string; stderr: string }
    expect(snap.stdout.trim()).toBe('你好')
    expect(snap.stderr.trim()).toBe('错误')
  })
})

describe.skipIf(process.platform !== 'win32')('execute_code shell jobs on Windows (T3)', () => {
  /** The snapshot of a shell command once it has finished. */
  function shell(runner: CodeJobRunner, code: string, cwd?: string) {
    return runner.whenDone(runner.start({ language: 'shell', code, cwd }))
  }

  /** The trimmed, non-empty lines a shell command wrote to stdout. */
  async function shellLines(runner: CodeJobRunner, code: string, cwd?: string): Promise<string[]> {
    const snapshot = await shell(runner, code, cwd)
    return (snapshot?.stdout ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  }

  it('runs in PowerShell and reads what it writes as UTF-8', async () => {
    const workspace = mkdtempSync(path.join(os.tmpdir(), 'coworker-code-shell-'))
    dirs.push(workspace)
    writeFileSync(path.join(workspace, '中文.txt'), '')
    const runner = makeRunner()
    expect(await shellLines(runner, "Write-Output '你好'")).toEqual(['你好'])
    expect(await shellLines(runner, 'Get-ChildItem -Name', workspace)).toEqual(['中文.txt'])
    // A console tool started from the shell follows the console code page as well.
    expect(await shellLines(runner, 'cmd /c dir /b', workspace)).toEqual(['中文.txt'])
  })

  it('passes a command to PowerShell unchanged', async () => {
    const runner = makeRunner()
    // The quotes are the string's delimiters, as in any shell but cmd.
    expect(await shellLines(runner, 'Write-Output "a & b"')).toEqual(['a & b'])
    expect(await shellLines(runner, '$x = 3; Write-Output "x=$x"')).toEqual(['x=3'])
    expect(await shellLines(runner, "Write-Output 'it''s \"q\"'")).toEqual(['it\'s "q"'])
    expect(await shellLines(runner, 'node -e "console.log(6 * 7)"')).toEqual(['42'])
    expect(await shellLines(runner, "Write-Output hello | ForEach-Object { $_ + '!' }")).toEqual([
      'hello!',
    ])
  })

  it('returns the exit code of the command', async () => {
    const runner = makeRunner()
    const codeOf = async (code: string) => (await shell(runner, code))?.exit_code
    expect(await codeOf('Write-Output ok')).toBe(0)
    expect(await codeOf('exit 3')).toBe(3)
    // Any failed statement makes PowerShell exit with 1, whatever the tool returned.
    expect(await codeOf('cmd /c exit 3')).toBe(1)
    expect(await codeOf('Get-Item definitely-missing-item')).toBe(1)
  })

  it.skipIf(!hasPython)('starts Python in UTF-8 mode as well', async () => {
    // Empty values leave Python with its locale default, as on a machine that
    // sets neither variable: a Chinese Windows then writes GBK.
    vi.stubEnv('PYTHONUTF8', '')
    vi.stubEnv('PYTHONIOENCODING', '')
    expect(await shellLines(makeRunner(), 'python -c "print(\'你好\')"')).toEqual(['你好'])
  })

  it('stops a running shell job together with the processes it started', async () => {
    const workspace = mkdtempSync(path.join(os.tmpdir(), 'coworker-code-shell-'))
    dirs.push(workspace)
    const runner = makeRunner()
    const id = runner.start({
      language: 'shell',
      cwd: workspace,
      code: "node -e \"setTimeout(() => require('fs').writeFileSync('late.txt', 'x'), 1500)\"",
    })
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(runner.kill(id)).toBe(true)
    await runner.whenDone(id)
    // The process inside the shell outlives the kill if the tree was not stopped.
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect(existsSync(path.join(workspace, 'late.txt'))).toBe(false)
  })
})

describe('code tools keep their schema contract (T3)', () => {
  it('documents cwd, output_limit and the node default', () => {
    const tools: Tool[] = createCodeTools(makeRunner())
    const definition = tools[0]!.definition
    const properties = definition.parameters['properties'] as Record<
      string,
      Record<string, unknown>
    >
    expect(properties['language']?.['default']).toBe('node')
    expect(Object.keys(properties)).toEqual([
      'language',
      'code',
      'timeout_seconds',
      'cwd',
      'output_limit',
      'block',
    ])
    expect(definition.parameters['required']).toEqual(['code'])
  })

  it('describes block in the active language through the tool_schema catalog', () => {
    const registry = new ToolRegistry()
    for (const tool of createCodeTools(makeRunner())) registry.register(tool)
    const description = (locale: 'zh-CN' | 'en'): string | undefined =>
      withLocale(locale, () => {
        const definition = registry.definitions().find((d) => d.name === 'execute_code')!
        return (definition.parameters['properties'] as Record<string, { description?: string }>)[
          'block'
        ]?.description
      })

    expect(description('zh-CN')).toBe(tr('tool_schema.parameter.execute_code.block'))
    expect(description('en')).toBe(
      withLocale('en', () => tr('tool_schema.parameter.execute_code.block')),
    )
    expect(description('en')).not.toBe(description('zh-CN'))
  })
})

describe('execute_code block (bubble scope)', () => {
  it('waits for a long job and returns its result inline when block is allowed', async () => {
    const { executeCode } = makeTools(makeRunner(), { quickWaitMs: 300, allowBlock: true })
    const out = await executeCode.execute({ language: 'node', code: LONG_JOB, block: true })
    const snap = JSON.parse(text(out)) as { status: string; stdout: string }
    // Without the wait the job had come back as running after 300 ms.
    expect(snap).toMatchObject({ status: 'done', exit_code: 0 })
    expect(snap.stdout.trim()).toBe('late output')
    expect(isError(out)).toBe(false)
  })

  it('ignores block on the main thread, which has an inbox for the late result', async () => {
    const runner = makeRunner()
    const inbox = new InboxWatcher()
    const { executeCode } = makeTools(runner, { inbox, quickWaitMs: 300 })

    const started = text(
      await executeCode.execute({ language: 'node', code: LONG_JOB, block: true }),
    )
    const id = jobId(started)
    expect(started).toBe(
      tr('tool_result.code.running', {
        id,
        timeout: runner.hardTimeoutMs / 1000,
        cwd: process.cwd(),
        environment: `node=${process.execPath}`,
      }),
    )
    await runner.whenDone(id)
    expect(inbox.getPending()).toHaveLength(1)
  })

  it('returns a blocked job that hits its timeout as an error with its output', async () => {
    const { executeCode } = makeTools(makeRunner({ hardTimeoutMs: 1_200 }), {
      allowBlock: true,
    })
    const out = await executeCode.execute({
      language: 'node',
      code: "console.log('started'); " + SLOW_CODE,
      block: true,
    })
    expect(isError(out)).toBe(true)
    const snap = JSON.parse(text(out)) as { status: string; stdout: string }
    expect(snap.status).toBe('timed_out')
    expect(snap.stdout).toContain('started')
  })

  it('stops waiting when the call is cancelled and leaves the job to the caller', async () => {
    const runner = makeRunner()
    const start = vi.spyOn(runner, 'start')
    const { executeCode } = makeTools(runner, { allowBlock: true })
    const controller = new AbortController()
    const waiting = executeCode.execute(
      { language: 'node', code: "console.log('started'); " + SLOW_CODE, block: true },
      { signal: controller.signal },
    )
    const id = start.mock.results[0]!.value
    // The job is running once its first line is out, so the wait is really in progress.
    await vi.waitFor(() => expect(runner.snapshot(id)?.stdout).toContain('started'))

    controller.abort()
    // Still running: the wait ended, the job did not.
    expect(jobId(text(await waiting))).toBe(id)
    expect(runner.snapshot(id)?.status).toBe('running')
  })

  it('tells a caller without an inbox to poll, not to wait for a notice', async () => {
    const runner = makeRunner()
    const { executeCode, getCodeResult } = makeTools(runner, { quickWaitMs: 300 })
    const id = jobId(text(await executeCode.execute({ language: 'node', code: SLOW_CODE })))

    const polled = text(await getCodeResult.execute({ job_id: id }))
    expect(polled).toContain(tr('tool_result.code.poll_hint_no_notify'))
    expect(polled).not.toContain(tr('tool_result.code.poll_hint'))

    // The hint is catalog text, so the English caller reads it in English.
    const english = withLocale('en', () => tr('tool_result.code.poll_hint_no_notify'))
    expect(english).not.toBe(tr('tool_result.code.poll_hint_no_notify'))
    expect(text(await withLocale('en', () => getCodeResult.execute({ job_id: id })))).toContain(
      english,
    )
  })
})
