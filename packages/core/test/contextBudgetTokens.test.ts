import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { withLocale } from '@coworker/i18n'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ContextBudgetMonitor,
  Identity,
  InboxWatcher,
  ShortTermMemory,
  SystemPromptBuilder,
  configureLogging,
  estimateTextTokens,
  flushLogging,
  resetLogging,
  tr,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-budget-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 300 Chinese characters about a project: one unbroken CJK run. */
const CJK_NOTES = '项目迁移计划'.repeat(50)

function monitorWith(options: {
  maxTokens: number
  pin?: { content: string; systemManaged?: boolean }
  thinking?: string
  threshold?: number
}): { monitor: ContextBudgetMonitor; inbox: InboxWatcher } {
  const stm = new ShortTermMemory(undefined, { maxTokens: options.maxTokens, treeEnabled: true })
  if (options.pin) {
    stm.pin('notes', 'Notes', options.pin.content, {
      systemManaged: options.pin.systemManaged ?? false,
    })
  }
  const tmp = makeTempDir('monitor')
  const thinkingPath = path.join(tmp, 'thinking.md')
  if (options.thinking !== undefined) writeFileSync(thinkingPath, options.thinking, 'utf8')
  const identityDir = path.join(tmp, 'identity')
  mkdirSync(identityDir, { recursive: true })
  const promptBuilder = new SystemPromptBuilder({
    identity: new Identity(identityDir),
    thinkingPath,
  })
  const inbox = new InboxWatcher()
  const monitor = new ContextBudgetMonitor(stm, promptBuilder, inbox, {
    threshold: options.threshold ?? 0.19,
  })
  return { monitor, inbox }
}

describe('context budget token estimate', () => {
  it('counts a Chinese pin at its real size instead of a quarter of it', () => {
    const { monitor, inbox } = monitorWith({ maxTokens: 1000, pin: { content: CJK_NOTES } })
    expect(CJK_NOTES.length).toBe(300)

    monitor.onCycle()

    const snapshot = monitor.snapshot!
    // One token per CJK character; characters / 4 would have reported 75.
    expect(snapshot.model_pin_tokens).toBe(estimateTextTokens(CJK_NOTES))
    expect(snapshot.model_pin_tokens).toBe(300)
    expect(snapshot.model_authored_tokens).toBe(300)
    // 300 of 1000 tokens is well over the 19% limit, so the model is told.
    expect(snapshot.over_budget).toBe(true)
    expect(inbox.size).toBe(1)
    expect(String(inbox.getPending()[0]!.content)).toContain(
      tr('memory.budget.notice', {
        authored: 300,
        window: 1000,
        percent: '30.0',
        model_pins: 300,
        thinking: 0,
        threshold: '19.0',
      }),
    )
  })

  it('would not have hidden a Chinese overrun behind a quarter estimate', () => {
    // A size where the two estimates disagree about the verdict: 200 tokens is
    // 20% of the window (over the limit), while the quarter estimate (50) is not.
    const overrun = CJK_NOTES.slice(0, 200)
    const { monitor } = monitorWith({ maxTokens: 1000, pin: { content: overrun } })

    monitor.onCycle()

    expect(monitor.snapshot!.ratio).toBe(0.2)
    expect(monitor.snapshot!.over_budget).toBe(true)
    // The quarter estimate (50 tokens, 5%) is below the limit.
    expect(Math.ceil(overrun.length / 4) / 1000).toBeLessThan(0.19)
  })

  it('uses the same estimator for English text', () => {
    const english = 'Release the fix on Friday and write the release notes afterwards.'
    const { monitor } = monitorWith({ maxTokens: 100, pin: { content: english } })

    monitor.onCycle()

    expect(monitor.snapshot!.model_pin_tokens).toBe(estimateTextTokens(english))
    expect(monitor.snapshot!.model_pin_tokens).not.toBe(Math.ceil(english.length / 4))
  })

  it('leaves system-managed and empty pins out of the budget', () => {
    const { monitor, inbox } = monitorWith({
      maxTokens: 1000,
      pin: { content: CJK_NOTES, systemManaged: true },
    })

    monitor.onCycle()

    expect(monitor.snapshot!.model_pin_tokens).toBe(0)
    expect(monitor.snapshot!.over_budget).toBe(false)
    expect(inbox.size).toBe(0)
  })

  it('counts thinking.md with the estimator as well', () => {
    const thinking = CJK_NOTES.slice(0, 240) // 240 tokens = 24% of the window
    const { monitor, inbox } = monitorWith({ maxTokens: 1000, thinking })

    monitor.onCycle()

    expect(monitor.snapshot!.thinking_tokens).toBe(estimateTextTokens(thinking))
    expect(monitor.snapshot!.thinking_tokens).toBe(240)
    expect(monitor.snapshot!.over_budget).toBe(true)
    expect(inbox.size).toBe(1)
  })

  it('reports no thinking tokens without a thinking.md and for an empty one', () => {
    const { monitor } = monitorWith({ maxTokens: 1000 })
    monitor.onCycle()
    expect(monitor.snapshot!.thinking_tokens).toBe(0)

    const empty = monitorWith({ maxTokens: 1000, thinking: '   \n ' })
    empty.monitor.onCycle()
    expect(empty.monitor.snapshot!.thinking_tokens).toBe(0)
  })

  it('keeps the budget reminder out of the console and in the log file', async () => {
    const logPath = path.join(makeTempDir('log'), 'coworker.log')
    const lines: string[] = []
    configureLogging({
      filePath: logPath,
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    cleanups.push(() => resetLogging())
    const { monitor, inbox } = monitorWith({ maxTokens: 1000, pin: { content: CJK_NOTES } })

    monitor.onCycle()
    await flushLogging()

    expect(inbox.size).toBe(1)
    // The reminder can come back after every compression: the console stays quiet.
    expect(lines).toEqual([])
    expect(readFileSync(logPath, 'utf8')).toContain(
      'DEBUG    | core.contextBudget | Context budget reminder: model-authored ~300 tokens (30.0% > 19% of 1000)',
    )
  })

  it('points to the TypeScript estimateTextTokens helper in both locales', () => {
    for (const locale of ['zh-CN', 'en'] as const) {
      const notice = withLocale(locale, () => {
        const { monitor, inbox } = monitorWith({ maxTokens: 1000, pin: { content: CJK_NOTES } })
        monitor.onCycle()
        return String(inbox.getPending()[0]!.content)
      })
      expect(notice).toContain('estimateTextTokens')
      expect(notice).toContain('packages/core/src/context/tokenUtils.ts')
      expect(notice).not.toContain('token_utils.py')
    }
  })
})
