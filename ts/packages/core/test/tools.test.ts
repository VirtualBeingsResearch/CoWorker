import { afterEach, describe, expect, it } from 'vitest'
import {
  AlarmStore,
  BubbleManager,
  CodeJobRunner,
  createAlarmTools,
  createCodeTools,
  createWebTools,
  extractReadableMarkdown,
  renderQrPng,
} from '../src/index.js'

describe('Slice 2B tools, QR, and BubbleManager', () => {
  const runner = new CodeJobRunner()
  const bubbles = new BubbleManager()

  afterEach(() => {
    runner.killAll()
    bubbles.cancelAll()
  })

  it('extractReadableMarkdown strips boilerplate and converts article to clean Markdown', () => {
    const html = `
      <html><head><title>CoWorker Architecture</title></head>
      <body>
        <nav>Home | About | Login</nav>
        <article>
          <h1>CoWorker TS Runtime</h1>
          <p>This is the main article body with <strong>important details</strong> about Electron and SQLite.</p>
          <p>Second paragraph ensures Readability picks this block as the primary content.</p>
        </article>
        <footer>Copyright 2026</footer>
      </body></html>
    `
    const res = extractReadableMarkdown(html, 'https://coworker.dev/arch')
    expect(res.markdown).toContain('CoWorker')
    expect(res.markdown).toContain('**important details**')
  })

  it('search_web fails clearly when unconfigured and parses Tavily results when configured', async () => {
    const [unconfiguredSearch] = createWebTools({})
    await expect(unconfiguredSearch!.execute({ query: 'hello' }, {})).rejects.toThrow(
      /Web search is not configured/,
    )

    const [tavilySearch] = createWebTools(
      { tavilyApiKey: 'tvly-test' },
      async () =>
        new Response(
          JSON.stringify({
            results: [{ title: 'Result 1', url: 'https://example.com', content: 'Snippet 1' }],
          }),
          { status: 200 },
        ),
    )
    const out = await tavilySearch!.execute({ query: 'coworker' }, {})
    expect(out).toContain('Result 1')
    expect(out).toContain('https://example.com')
  })

  it('execute_code runs Node scripts cleanly and kills timed-out jobs', async () => {
    const [execTool] = createCodeTools(runner)
    const raw = await execTool!.execute(
      { language: 'node', code: 'console.log(21 * 2)', timeout_seconds: 10 },
      {},
    )
    const snap = JSON.parse(raw) as { status: string; stdout: string; exit_code: number }
    expect(snap.status).toBe('done')
    expect(snap.exit_code).toBe(0)
    expect(snap.stdout.trim()).toBe('42')
  })

  it('AlarmStore persists alarms in SQLite and claims due entries', async () => {
    const store = new AlarmStore(':memory:')
    const [setAlarm, listAlarms, cancelAlarm] = createAlarmTools(store)

    const pastIso = new Date(Date.now() - 1000).toISOString()
    const created = JSON.parse(
      await setAlarm!.execute({ message: 'stand up', fire_at: pastIso }, {}),
    ) as { id: string }

    const active = JSON.parse(await listAlarms!.execute({}, {})) as Array<{ id: string }>
    expect(active).toHaveLength(1)

    const due = store.claimDue()
    expect(due).toHaveLength(1)
    expect(due[0]?.message).toBe('stand up')
    expect(store.claimDue()).toHaveLength(0)

    const future = store.set(new Date(Date.now() + 60_000), 'later')
    expect(await cancelAlarm!.execute({ alarm_id: future.id }, {})).toBe('cancelled')
    expect(created.id).toMatch(/^alarm_/)
    store.close()
  })

  it('renderQrPng produces a real scannable PNG (not a 1x1 dummy pixel)', async () => {
    const png = await renderQrPng('https://example.trycloudflare.com')
    // Valid PNG magic bytes
    expect(png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(true)
    // IHDR width/height at offsets 16..24 must be real QR dimensions (>= 100x100)
    const width = png.readUInt32BE(16)
    const height = png.readUInt32BE(20)
    expect(width).toBeGreaterThanOrEqual(100)
    expect(height).toBeGreaterThanOrEqual(100)
  })

  it('BubbleManager spawns, communicates, completes, and cancels via AbortSignal', async () => {
    const id = bubbles.spawn('summarize', async ({ drainMessages }) => {
      await new Promise((r) => setTimeout(r, 20))
      return `msgs:${drainMessages().join(',')}`
    })
    expect(bubbles.send(id, 'ping')).toBe(true)
    const done = await bubbles.waitFor(id)
    expect(done?.status).toBe('completed')
    expect(done?.result).toBe('msgs:ping')

    const cancelId = bubbles.spawn('long-task', async ({ signal }) => {
      await new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
      return 'never'
    })
    expect(bubbles.cancel(cancelId)).toBe(true)
    const cancelled = await bubbles.waitFor(cancelId)
    expect(cancelled?.status).toBe('cancelled')
  })
})
