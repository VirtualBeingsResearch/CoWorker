import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryEngine, NoopEmbedder, SqliteMemoryStore } from '@coworker/memory'
import {
  AgentRuntime,
  Brain,
  classifyCycleError,
  LLMRequestError,
  MockLLMProvider,
  NoActiveModelError,
  parseRetryAfterMs,
  PiAIProvider,
  sanitizeErrorSummary,
  tr,
  withLocale,
  type UserErrorNotice,
} from '../src/index.js'

function makeMemory(): MemoryEngine {
  return new MemoryEngine({
    store: new SqliteMemoryStore(':memory:'),
    embedder: new NoopEmbedder(),
  })
}

describe('Structured error classification and redaction', () => {
  it('classifies all error categories accurately including quota-over-429 precedence', () => {
    expect(classifyCycleError(new Error('HTTP 503 Service Unavailable')).category).toBe('transient')
    expect(
      classifyCycleError(new Error('429 Too Many Requests: rate limit exceeded')).category,
    ).toBe('transient')
    expect(
      classifyCycleError(new Error('HTTP 429: insufficient_quota - check your billing')).category,
    ).toBe('quota')
    expect(
      classifyCycleError(new Error('HTTP 429: {"code":"1308","message":"usage limit"}')).category,
    ).toBe('quota')
    expect(classifyCycleError(new Error('HTTP 401: invalid_api_key')).category).toBe('auth')
    expect(classifyCycleError(new Error('HTTP 403: permission_error')).category).toBe('auth')
    expect(classifyCycleError(new NoActiveModelError()).category).toBe('config')
    expect(classifyCycleError(new Error('HTTP 404: model_not_found')).category).toBe('config')
    expect(
      classifyCycleError(new Error('400 prompt is too long: 210000 tokens > 200000 maximum'))
        .category,
    ).toBe('context_overflow')
    expect(classifyCycleError(new Error('HTTP 413 Request Entity Too Large')).category).toBe(
      'context_overflow',
    )
    expect(
      classifyCycleError(new Error('HTTP 400: invalid_request_error: bad tool_use_id')).category,
    ).toBe('invalid_request')
    expect(classifyCycleError(new Error('fetch failed: ECONNRESET')).category).toBe('transient')
    expect(classifyCycleError(new Error('something completely unexpected')).category).toBe(
      'unknown',
    )
  })

  it('parses Retry-After seconds, milliseconds, and HTTP dates', () => {
    expect(parseRetryAfterMs({ 'Retry-After': '12' })).toBe(12_000)
    expect(parseRetryAfterMs({ 'retry-after-ms': '4500' })).toBe(4_500)
    const now = Date.UTC(2026, 11, 1, 12, 0, 0)
    expect(parseRetryAfterMs({ 'retry-after': 'Tue, 01 Dec 2026 12:00:30 GMT' }, now)).toBe(30_000)
    expect(parseRetryAfterMs({})).toBeNull()
  })

  it('redacts bearer tokens, API keys, and query secrets from error summaries', () => {
    const raw = new Error(
      'Request failed with Authorization: Bearer secret_token_123 and key sk-abcdef1234567890 at https://api.example.com/v1?api_key=xyz987&x=1',
    )
    const summary = sanitizeErrorSummary(raw)
    expect(summary).not.toContain('secret_token_123')
    expect(summary).not.toContain('sk-abcdef1234567890')
    expect(summary).not.toContain('xyz987')
    expect(summary).toContain('Bearer [REDACTED]')
    expect(summary).toContain('[REDACTED]')
  })

  it('captures HTTP status and Retry-After in PiAIProvider and throws LLMRequestError', async () => {
    const provider = new PiAIProvider({
      name: 'openai-test',
      type: 'openai_compatible',
      apiKey: 'sk-test-key',
      baseUrl: 'https://api.example.test/v1',
      defaultModel: 'gpt-test',
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { message: 'Too many requests, slow down' } }), {
          status: 429,
          headers: {
            'content-type': 'application/json',
            'retry-after': '7',
          },
        }),
    })

    let caught: unknown
    try {
      await provider.complete({
        messages: [{ role: 'user', content: 'hello' }],
      })
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(LLMRequestError)
    const reqErr = caught as LLMRequestError
    expect(reqErr.category).toBe('transient')
    expect(reqErr.statusCode).toBe(429)
    expect(reqErr.retryAfterMs).toBe(7_000)
    expect(reqErr.provider).toBe('openai-test')
    expect(reqErr.model).toBe('gpt-test')
  })
})

describe('Brain fail-fast fallback vs transient retry', () => {
  it('fails fast on auth/quota/overflow/invalid_request and falls back immediately', async () => {
    for (const category of [
      'auth',
      'quota',
      'config',
      'context_overflow',
      'invalid_request',
    ] as const) {
      let primaryCalls = 0
      let fallbackCalls = 0
      const brain = new Brain('primary', 'p1', { retryBackoffMs: 0 })
      brain.registerProvider(
        new MockLLMProvider('primary', 'p1', () => {
          primaryCalls += 1
          throw new LLMRequestError(`primary ${category} failure`, {
            category,
            provider: 'primary',
            model: 'p1',
          })
        }),
      )
      brain.registerProvider(
        new MockLLMProvider('backup', 'b1', () => {
          fallbackCalls += 1
          return 'recovered-on-backup'
        }),
      )
      brain.updateModelConfig({ fallbacks: ['backup/b1'] })

      const res = await brain.think([{ role: 'user', content: 'hi' }])
      expect(res.content).toBe('recovered-on-backup')
      expect(primaryCalls).toBe(1)
      expect(fallbackCalls).toBe(1)
    }
  })

  it('retries transient errors 3 times before falling back', async () => {
    let primaryCalls = 0
    const brain = new Brain('primary', 'p1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider('primary', 'p1', () => {
        primaryCalls += 1
        throw new LLMRequestError('HTTP 503 overloaded', {
          category: 'transient',
          statusCode: 503,
          provider: 'primary',
          model: 'p1',
        })
      }),
    )
    brain.registerProvider(new MockLLMProvider('backup', 'b1', () => 'from-backup'))
    brain.updateModelConfig({ fallbacks: ['backup/b1'] })

    const res = await brain.think([{ role: 'user', content: 'hi' }])
    expect(res.content).toBe('from-backup')
    expect(primaryCalls).toBe(3)
  })
})

describe('AgentRuntime layered error recovery and user notices', () => {
  const cleanups: Array<() => void> = []
  const dirs: string[] = []

  afterEach(() => {
    vi.useRealTimers()
    while (cleanups.length > 0) cleanups.pop()?.()
    while (dirs.length > 0) {
      const dir = dirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  function makeBackupDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-err-recovery-'))
    dirs.push(dir)
    return dir
  }

  it('never wipes context or creates emergency backups on repeated transient errors', async () => {
    vi.useFakeTimers()
    const backupDir = makeBackupDir()
    let failCount = 0
    let shouldFail = true
    const notices: UserErrorNotice[] = []

    const brain = new Brain('primary', 'p1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider('primary', 'p1', () => {
        if (shouldFail) {
          failCount += 1
          throw new LLMRequestError('HTTP 503 Service Unavailable', {
            category: 'transient',
            statusCode: 503,
            provider: 'primary',
            model: 'p1',
          })
        }
        return 'back online'
      }),
    )

    const runtime = new AgentRuntime({
      brain,
      memory: makeMemory(),
      backupDir,
      enforceToolRequired: false,
      onUserErrorNotice: (n) => {
        notices.push(n)
      },
    })
    cleanups.push(() => runtime.close())

    runtime.enqueue({
      sender_id: 'telegram:42',
      content: 'please remember this important context',
      conversation_id: 'c1',
      source: 'telegram',
    })
    runtime.startLoop()

    // Drive 7 consecutive failed cycles (2, 4, 8, 16, 32, 60s backoff).
    await vi.advanceTimersByTimeAsync(0)
    expect(runtime.state.error_state).toMatchObject({
      category: 'transient',
      status_code: 503,
      consecutive_count: 1,
      backoff_seconds: 2,
      recovery_action: 'retrying',
    })
    // User gets notified once with localized transient notice, no raw error leakage.
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      participant_id: 'telegram:42',
      category: 'transient',
      context_reset: false,
    })

    for (const sec of [2, 4, 8, 16, 32, 60]) {
      await vi.advanceTimersByTimeAsync(sec * 1000)
    }
    expect(failCount).toBe(21) // 7 cycles * 3 tries each
    expect(runtime.state.error_state).toMatchObject({
      category: 'transient',
      consecutive_count: 7,
      backoff_seconds: 60,
    })
    // Context is completely preserved, no system_error pollution, no emergency backup written!
    expect(
      runtime.shortTerm.all().some((m) => String(m.content).includes('important context')),
    ).toBe(true)
    expect(runtime.shortTerm.all().some((m) => m.source === 'system_error')).toBe(false)
    expect(runtime.shortTerm.all().some((m) => m.source === 'system_recovery')).toBe(false)
    expect(readdirSync(backupDir).filter((f) => f.startsWith('emergency_backup_'))).toEqual([])
    // Throttled: still only 1 notice within 5 minutes for the same category.
    expect(notices).toHaveLength(1)

    // Service recovers on next retry: error_state clears automatically.
    shouldFail = false
    await vi.advanceTimersByTimeAsync(60_000)
    expect(runtime.state.error_state).toBeNull()
    expect(runtime.state.cycle_count).toBe(1)

    await runtime.stopLoop()
  })

  it('uses long backoff (up to 300s) on auth/quota errors, preserves context, and wakes immediately on switchModel or resume', async () => {
    vi.useFakeTimers()
    const backupDir = makeBackupDir()
    const notices: UserErrorNotice[] = []

    const brain = new Brain('bad-auth', 'm1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider('bad-auth', 'm1', () => {
        throw new LLMRequestError('HTTP 401 invalid_api_key sk-secret123456', {
          category: 'auth',
          statusCode: 401,
          provider: 'bad-auth',
          model: 'm1',
        })
      }),
    )
    brain.registerProvider(new MockLLMProvider('good', 'g1', () => 'healthy response'))

    const runtime = new AgentRuntime({
      brain,
      memory: makeMemory(),
      backupDir,
      enforceToolRequired: false,
      onUserErrorNotice: (n) => {
        notices.push(n)
      },
    })
    cleanups.push(() => runtime.close())

    runtime.enqueue({
      sender_id: 'wecom:alice',
      content: 'hello',
      conversation_id: null,
      source: 'wecom',
    })
    runtime.startLoop()
    await vi.advanceTimersByTimeAsync(0)

    expect(runtime.state.error_state).toMatchObject({
      category: 'auth',
      status_code: 401,
      consecutive_count: 1,
      backoff_seconds: 15,
      recovery_action: 'long_backoff',
    })
    expect(runtime.state.error_state?.message).not.toContain('sk-secret123456')
    expect(notices).toHaveLength(1)
    expect(notices[0]?.category).toBe('auth')

    // A second external user messaging while in long backoff gets notified immediately.
    runtime.enqueue({
      sender_id: 'wecom:bob',
      content: 'are you there?',
      conversation_id: null,
      source: 'wecom',
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(notices.map((n) => n.participant_id)).toEqual(['wecom:alice', 'wecom:bob'])

    // Advance through 15s, 30s, 60s, 120s, 240s -> capped at 300s (5 minutes).
    for (const sec of [15, 30, 60, 120, 240]) {
      await vi.advanceTimersByTimeAsync(sec * 1000)
    }
    expect(runtime.state.error_state?.backoff_seconds).toBe(300)
    expect(readdirSync(backupDir).filter((f) => f.startsWith('emergency_backup_'))).toEqual([])
    expect(runtime.shortTerm.all().some((m) => String(m.content).includes('hello'))).toBe(true)

    // Switching to a healthy model immediately wakes the loop without waiting 300s!
    brain.switchModel('good', 'g1')
    await vi.advanceTimersByTimeAsync(0)
    expect(runtime.state.error_state).toBeNull()
    expect(runtime.state.cycle_count).toBe(1)

    await runtime.stopLoop()
  })

  it('attempts emergency compression on context_overflow before falling back to backup and reset', async () => {
    vi.useFakeTimers()
    const backupDir = makeBackupDir()
    const notices: UserErrorNotice[] = []
    let mainCalls = 0

    const brain = new Brain('primary', 'p1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider('primary', 'p1', (req) => {
        // Summary calls always send a single-message transcript; main calls carry the conversation.
        if (req.messages.length === 1) {
          return 'Compressed summary of earlier turns.'
        }
        mainCalls += 1
        // Overflow while context has > 4 wire messages; succeed once emergency compression shrinks it.
        if (req.messages.length > 4) {
          throw new LLMRequestError('prompt is too long: 210000 tokens > 200000 maximum', {
            category: 'context_overflow',
            statusCode: 400,
            provider: 'primary',
            model: 'p1',
          })
        }
        return 'answered after compression'
      }),
    )

    const runtime = new AgentRuntime({
      brain,
      memory: makeMemory(),
      backupDir,
      enforceToolRequired: false,
      onUserErrorNotice: (n) => {
        notices.push(n)
      },
    })
    cleanups.push(() => runtime.close())

    runtime.shortTerm.append({ role: 'user', content: 'old message 1', source: 'rest' })
    runtime.shortTerm.append({ role: 'assistant', content: 'old reply 1', source: 'primary/p1' })
    runtime.shortTerm.append({ role: 'user', content: 'old message 2', source: 'rest' })
    runtime.shortTerm.append({ role: 'assistant', content: 'old reply 2', source: 'primary/p1' })
    runtime.enqueue({
      sender_id: 'user-1',
      content: 'latest question',
      conversation_id: null,
      source: 'rest',
    })

    runtime.startLoop()
    await vi.advanceTimersByTimeAsync(0)

    expect(mainCalls).toBe(2)
    expect(runtime.state.cycle_count).toBe(1)
    expect(runtime.state.error_state).toBeNull()
    // Recovered silently via compression: no emergency backup and no error spam to user!
    expect(readdirSync(backupDir).filter((f) => f.startsWith('emergency_backup_'))).toEqual([])
    expect(notices).toHaveLength(0)

    await runtime.stopLoop()
  })

  it('creates an emergency backup only once on unrecoverable errors and does not spam empty backups', async () => {
    vi.useFakeTimers()
    const backupDir = makeBackupDir()
    const notices: UserErrorNotice[] = []

    const brain = new Brain('primary', 'p1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider('primary', 'p1', () => {
        throw new LLMRequestError('HTTP 400 invalid_request_error: malformed payload', {
          category: 'invalid_request',
          statusCode: 400,
          provider: 'primary',
          model: 'p1',
        })
      }),
    )

    const runtime = new AgentRuntime({
      brain,
      memory: makeMemory(),
      backupDir,
      enforceToolRequired: false,
      onUserErrorNotice: (n) => {
        notices.push(n)
      },
    })
    cleanups.push(() => runtime.close())

    runtime.enqueue({
      sender_id: 'telegram:99',
      content: 'trigger invalid request',
      conversation_id: 'chat-99',
      source: 'telegram',
    })
    runtime.startLoop()

    // First 4 failures wait 1s, 2s, 4s, 8s; 5th resets substantive context and writes 1 backup.
    await vi.advanceTimersByTimeAsync(0)
    expect(notices).toHaveLength(1)
    expect(notices[0]?.context_reset).toBe(false)

    for (const sec of [1, 2, 4, 8]) {
      await vi.advanceTimersByTimeAsync(sec * 1000)
    }
    const backupsAfterFirstReset = readdirSync(backupDir).filter((f) =>
      f.startsWith('emergency_backup_'),
    )
    expect(backupsAfterFirstReset).toHaveLength(1)
    expect(runtime.shortTerm.all().map((m) => m.source)).toEqual(['system_recovery'])
    // Escalation to context_reset sends a second notice telling the user to resend.
    expect(notices).toHaveLength(2)
    expect(notices[1]).toMatchObject({
      participant_id: 'telegram:99',
      context_reset: true,
    })

    // Continue failing after the 30s cooldown with NO new substantive content:
    // must NOT write a second empty emergency backup!
    await vi.advanceTimersByTimeAsync(30_000)
    for (const sec of [1, 2, 4, 8, 15, 30]) {
      await vi.advanceTimersByTimeAsync(sec * 1000)
    }
    const backupsAfterContinuedOutage = readdirSync(backupDir).filter((f) =>
      f.startsWith('emergency_backup_'),
    )
    expect(backupsAfterContinuedOutage).toHaveLength(1)
    expect(existsSync(path.join(backupDir, backupsAfterFirstReset[0]!))).toBe(true)

    await runtime.stopLoop()
  })

  it('localizes user error notices for both zh-CN and en locales and skips internal senders', async () => {
    vi.useFakeTimers()
    const brain = new Brain('primary', 'p1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider('primary', 'p1', () => {
        throw new LLMRequestError('HTTP 402 insufficient_quota', {
          category: 'quota',
          statusCode: 402,
          provider: 'primary',
          model: 'p1',
        })
      }),
    )

    for (const locale of ['zh-CN', 'en'] as const) {
      await withLocale(locale, async () => {
        const notices: UserErrorNotice[] = []
        const runtime = new AgentRuntime({
          brain,
          memory: makeMemory(),
          enforceToolRequired: false,
          onUserErrorNotice: (n) => {
            notices.push(n)
          },
        })
        cleanups.push(() => runtime.close())

        runtime.enqueue({
          sender_id: 'system',
          content: 'internal ping',
          conversation_id: null,
          source: 'system',
        })
        runtime.enqueue({
          sender_id: 'telegram:7',
          content: 'hi',
          conversation_id: null,
          source: 'telegram',
        })
        runtime.startLoop()
        await vi.advanceTimersByTimeAsync(0)

        expect(notices).toHaveLength(1)
        expect(notices[0]?.participant_id).toBe('telegram:7')
        expect(notices[0]?.message).toBe(tr('loop.user_error_quota'))
        await runtime.stopLoop()
      })
    }
  })
})
