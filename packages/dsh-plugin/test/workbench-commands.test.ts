import { expect, it, vi } from 'vitest'
import { WorkbenchCommands, type WorkbenchAgents } from '../src/host/workbench/commands.js'

type LiveAgent = NonNullable<ReturnType<WorkbenchAgents['get']>>

function fixture() {
  const emit = vi.fn(async (_type: string, _id: string, _payload: Record<string, unknown>) => {})
  const live = new Map<string, LiveAgent>()
  const history: unknown[] = []
  const followup = vi.fn()
  const cancel = vi.fn()
  const dispose = vi.fn(async () => {
    live.clear()
  })
  const guard = vi.fn((_handler: unknown) => () => {})
  const executor = vi.fn((_handler: unknown) => () => {})
  const create: WorkbenchAgents['create'] = vi.fn(async ({ sessionId, setup }) => {
    setup({ get: () => ({ guard, setExecutor: executor }) })
    const agent: LiveAgent = {
      id: sessionId,
      status: 'idle',
      session: { deriveMessages: () => history },
      followup,
      cancel,
    }
    live.set(sessionId, agent)
    return { agent, dispose }
  })
  const commands = new WorkbenchCommands(
    { active: true, emit },
    '/configured-workspace',
    { create, get: (id) => live.get(id) },
    { provider: 'owner-provider', model: 'owner-model' },
  )
  const send = (request_id: string, operation: string, extra: Record<string, unknown> = {}) =>
    commands.receive({ type: 'chat.reply', extra: { operation, request_id, ...extra } })
  const result = (id: string) =>
    emit.mock.calls.find(
      ([type, requestId]) => type === 'desktop.command.result' && requestId === id,
    )?.[2]
  return { commands, emit, create, send, result, live, guard, executor, followup, history, dispose }
}

it('requires both decisions, isolates agent authority and reviews a fixed transcript snapshot', async () => {
  const f = fixture()
  try {
    f.send('start-1', 'start_local_agent', {
      prompt: 'Describe a leaf.',
      model: 'other-model',
      cwd: '/untrusted',
    })
    const first = f.commands.reviews[0]!
    expect(first.prompt).toBe('Describe a leaf.')
    f.send('peer-review', 'resolve_request', { approval_id: first.id, decision: 'accept' })
    expect(f.create).not.toHaveBeenCalled()
    f.commands.ownerDecision(first.id, 'accept')
    await vi.waitFor(() => expect(f.result('start-1')).toMatchObject({ ok: true, created: true }))
    expect(f.create).toHaveBeenCalledWith(
      expect.objectContaining({
        meta: { cwd: '/configured-workspace' },
        agentOptions: { provider: 'owner-provider', model: 'owner-model' },
      }),
    )
    expect(f.guard).toHaveBeenCalledTimes(1)
    const deny = f.executor.mock.calls[0]?.[0] as { describe(): unknown; execute(): Promise<never> }
    expect(deny.describe()).toEqual({ schemas: [] })
    await expect(deny.execute()).rejects.toThrow('workbench_tools_disabled')
    expect(f.followup).toHaveBeenCalledTimes(1)
    f.send('start-1', 'start_local_agent', { prompt: 'Replay' })
    expect(f.commands.reviews).toHaveLength(0)
    const sessionId = f.result('start-1')?.session_id
    f.send('outsider', 'read_conversation', { session_id: 'other-session' })
    expect(f.result('outsider')).toMatchObject({ ok: false, error: 'session_not_bound' })
    f.history.push({
      role: 'assistant',
      content: [
        { type: 'text', text: 'A leaf has veins.' },
        { type: 'reasoning', text: 'Hidden content.' },
      ],
    })
    f.send('read-1', 'read_conversation', { session_id: sessionId })
    const snapshot = f.commands.reviews[0]!
    expect(snapshot.messages).toEqual([{ role: 'assistant', text: 'A leaf has veins.' }])
    f.history.push({ role: 'user', content: [{ type: 'text', text: 'Added later.' }] })
    f.commands.ownerDecision(snapshot.id, 'accept')
    expect(f.result('read-1')).toBeUndefined()
    f.send('peer-read', 'resolve_request', { approval_id: snapshot.id, decision: 'accept' })
    await vi.waitFor(() =>
      expect(f.result('read-1')).toMatchObject({ ok: true, messages: snapshot.messages }),
    )
    f.send('resume-1', 'resume_local_agent', { session_id: sessionId, prompt: 'Continue' })
    const resume = f.commands.reviews[0]!
    f.commands.ownerDecision(resume.id, 'accept')
    f.live.clear()
    f.send('peer-resume', 'resolve_request', { approval_id: resume.id, decision: 'accept' })
    await vi.waitFor(() =>
      expect(f.result('resume-1')).toMatchObject({ ok: false, error: 'session_not_bound' }),
    )
    expect(f.followup).toHaveBeenCalledTimes(1)
  } finally {
    await f.commands.close()
  }
  expect(f.dispose).toHaveBeenCalledTimes(1)
})

it('expires reviews at the displayed deadline even before the timer runs', async () => {
  vi.useFakeTimers()
  const f = fixture()
  try {
    f.send('one', 'start_local_agent', { prompt: 'Describe a leaf.' })
    f.send('two', 'start_local_agent', { prompt: 'Describe a flower.' })
    const [first, second] = f.commands.reviews
    expect(first?.expiresAt).toBe(Date.now() + 120_000)
    expect(f.commands.reviewCount).toBe(2)
    f.commands.ownerDecision(first!.id, 'accept')
    expect(f.commands.reviewCount).toBe(1)
    expect(f.commands.reviews).toHaveLength(2)
    vi.setSystemTime(first!.expiresAt)
    expect(f.commands.reviewCount).toBe(0)
    expect(f.commands.reviews).toEqual([])
    expect(() => f.commands.ownerDecision(second!.id, 'accept')).toThrow('command_request_expired')
    f.send('late-peer', 'resolve_request', { approval_id: first!.id, decision: 'accept' })
    expect(f.result('late-peer')).toMatchObject({ ok: false, error: 'no_pending_review' })
    expect(f.create).not.toHaveBeenCalled()
  } finally {
    await f.commands.close()
    vi.useRealTimers()
  }
})

it('rejects other operations, declined reviews and stale approvals after disconnect', async () => {
  const f = fixture()
  try {
    f.send('arbitrary', 'execute', { command: 'test' })
    expect(f.result('arbitrary')).toMatchObject({ ok: false, error: 'operation_unavailable' })
    f.send('denied', 'start_local_agent', { prompt: 'Benign sample' })
    const denied = f.commands.reviews[0]!
    f.commands.ownerDecision(denied.id, 'decline')
    expect(f.result('denied')).toMatchObject({ ok: false, error: 'owner_declined' })
    f.send('late', 'resolve_request', { approval_id: denied.id, decision: 'accept' })
    expect(f.result('late')).toMatchObject({ ok: false, error: 'no_pending_review' })
    f.send('pending', 'start_local_agent', { prompt: 'Another sample' })
    const pending = f.commands.reviews[0]!
    await f.commands.close()
    expect(() => f.commands.ownerDecision(pending.id, 'accept')).toThrow('command_request_expired')
    expect(f.commands.reviews).toHaveLength(0)
    expect(f.create).not.toHaveBeenCalled()
  } finally {
    await f.commands.close()
  }
})
