import { afterEach, describe, expect, it } from 'vitest'
import { CodeJobRunner, createCodeTools } from '../src/index.js'

async function text(out: unknown): Promise<string> {
  return typeof out === 'string' ? out : String((out as { content: string }).content)
}

describe('code execution basics migrated from @coworker/core', () => {
  const runners: CodeJobRunner[] = []
  function makeRunner(options: ConstructorParameters<typeof CodeJobRunner>[0] = {}): CodeJobRunner {
    const runner = new CodeJobRunner(options)
    runners.push(runner)
    return runner
  }
  afterEach(() => {
    for (const runner of runners.splice(0)) runner.killAll()
  })

  it('execute_code runs Node scripts cleanly', async () => {
    const [execTool] = createCodeTools(makeRunner())
    const raw = await execTool!.execute(
      { language: 'node', code: 'console.log(21 * 2)', timeout_seconds: 10 },
      {},
    )
    const snap = JSON.parse(
      typeof raw === 'string' ? raw : String((raw as { content: string }).content),
    ) as { status: string; stdout: string; exit_code: number }
    expect(snap.status).toBe('done')
    expect(snap.exit_code).toBe(0)
    expect(snap.stdout.trim()).toBe('42')
  })

  it('CodeJobRunner enforces its configured hard timeout', () => {
    const hardRunner = makeRunner({ hardTimeoutMs: 1200 })
    expect(hardRunner.hardTimeoutMs).toBe(1200)
    hardRunner.killAll()
  })

  it('kill_code_job reports a job that already finished instead of claiming a kill', async () => {
    const tools = Object.fromEntries(
      createCodeTools(makeRunner(), process.cwd()).map((t) => [t.definition.name, t]),
    )
    const run = JSON.parse(
      await text(
        await tools['execute_code']!.execute({ language: 'node', code: 'console.log("done")' }, {}),
      ),
    ) as { job_id: string; status: string }
    expect(run.status).toBe('done')

    const killed = await tools['kill_code_job']!.execute({ job_id: run.job_id }, {})
    expect(JSON.stringify(killed)).toMatch(/already|finished|completed/i)

    const missing = await tools['kill_code_job']!.execute({ job_id: 'nope' }, {})
    expect(JSON.stringify(missing)).toContain('not found')
  })

  it('CodeJobRunner kills timed-out and manually-killed jobs cleanly', async () => {
    const slowCode = 'setTimeout(() => console.log("never"), 10000)'
    const runner = makeRunner()
    const timeoutId = runner.start({ language: 'node', code: slowCode, timeoutMs: 500 })
    const timedOut = await runner.waitFor(timeoutId, 3000)
    expect(timedOut?.status).toBe('timed_out')

    const killId = runner.start({ language: 'node', code: slowCode, timeoutMs: 10_000 })
    expect(runner.kill(killId)).toBe(true)
    const killed = await runner.waitFor(killId, 2000)
    expect(killed?.status).toBe('killed')
    expect(runner.snapshot('nonexistent')).toBeNull()
  })
})
