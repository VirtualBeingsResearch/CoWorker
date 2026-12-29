import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WireMessage } from '@coworker/contracts'
import { withLocale } from '@coworker/i18n'
import {
  BUBBLE_MAX_DEPTH,
  Brain,
  BubbleStore,
  bubbleToDict,
  completedBubbleSummaries,
  cleanupBubbleWorkspace,
  cleanupOrphanedBubbleWorkspaces,
  createBubbleTools,
  createFileTools,
  createSystemTools,
  createTaskTools,
  Identity,
  InboxWatcher,
  MockLLMProvider,
  prepareBubbleWorkspace,
  ShortTermMemory,
  SystemPromptBuilder,
  TaskStore,
  ToolRegistry,
  tr,
  type AgentState,
  type Bubble,
  type LLMCompleteRequest,
} from '../src/index.js'
import {
  CodeJobRunner,
  createCodeExecScopeFactory,
  createCodeTools,
} from '../../../plugins/tool-code-exec/src/index.js'
import { ToolScopeRegistry } from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
  vi.restoreAllMocks()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-bubble-nested-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

/** A real repository whose `/data` logs tree is ignored, like a production checkout. */
function initRepo(prefix = 'repo'): string {
  const root = tempDir(prefix)
  git(root, 'init', '-b', 'main')
  git(root, 'config', 'user.email', 'bubble@example.com')
  git(root, 'config', 'user.name', 'Bubble Test')
  git(root, 'config', 'commit.gpgsign', 'false')
  writeFileSync(path.join(root, '.gitignore'), '/data\n', 'utf8')
  writeFileSync(path.join(root, 'main.txt'), 'main\n', 'utf8')
  git(root, 'add', '-A')
  git(root, 'commit', '-m', 'init')
  return root
}

function usage(): Record<string, number> {
  return { input_tokens: 1, output_tokens: 1 }
}

function reply(
  content: string,
  toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [],
) {
  return {
    content,
    toolCalls,
    stopReason: toolCalls.length > 0 ? ('tool_use' as const) : ('end_turn' as const),
    model: 'm1',
    provider: 'mock',
    usage: usage(),
    reasoningContent: null,
  }
}

function done(result: string) {
  return reply('', [
    {
      id: `done_${Math.random().toString(16).slice(2)}`,
      name: 'bubble_done',
      arguments: { result },
    },
  ])
}

function makeBrain(responder: ConstructorParameters<typeof MockLLMProvider>[2]): Brain {
  const brain = new Brain('mock', 'm1', { retryBackoffMs: 0, messageTimePrefix: false })
  brain.registerProvider(new MockLLMProvider('mock', 'm1', responder, { models: ['m1'] }))
  return brain
}

function mainState(): AgentState {
  return {
    is_running: true,
    is_sleeping: false,
    paused: false,
    passive_mode: false,
    tick: false,
    idle_sleep_seconds: 30,
    current_provider: 'mock',
    current_model: 'm1',
    cycle_count: 1,
    setup_mode: false,
    restart_requested: false,
  }
}

function messageText(message: WireMessage): string {
  return typeof message.content === 'string'
    ? message.content
    : message.content.map((block) => String(block['text'] ?? '')).join('\n')
}

/** The goal of the bubble whose identity appears last in the request. */
function callerGoal(req: LLMCompleteRequest): string {
  // The bubble's own identity is appended after any forked parent identity, so
  // its id is the first one after the last identity marker. The goal lookup
  // keeps this independent of the catalog locale (apart from the marker text).
  const text = req.messages.map(messageText).join('\n')
  const marker = Math.max(text.lastIndexOf('[BUBBLE MODE]'), text.lastIndexOf('[泡泡模式]'))
  if (marker < 0 || !storeForResponders) return ''
  const id = /\b(bbl_[A-Za-z0-9_]+)\b/.exec(text.slice(marker))?.[1]
  return id ? (storeForResponders.get(id)?.goal ?? '') : ''
}

/** Store the responder closure reads bubble goals from; set by `harness`. */
let storeForResponders: BubbleStore | null = null

interface Harness {
  registry: ToolRegistry
  store: BubbleStore
  inbox: InboxWatcher
  builder: SystemPromptBuilder
  shortTerm: ShortTermMemory
  workspaceRoot: string
  logsDir: string
  dataDir: string
}

function harness(
  brain: Brain,
  root: string,
  options: {
    logsDir?: string
    workspaceRoot?: string
    shortTerm?: ShortTermMemory
  } = {},
): Harness {
  const workspaceRoot = options.workspaceRoot ?? root
  const logsDir = options.logsDir ?? path.join(root, 'data', 'logs')
  const dataDir = path.join(root, 'data')
  const store = new BubbleStore({ logsDir, workspaceRoot })
  storeForResponders = store
  const inbox = new InboxWatcher()
  const shortTerm = options.shortTerm ?? new ShortTermMemory(':memory:')
  const registry = new ToolRegistry()
  const builder = new SystemPromptBuilder({
    identity: new Identity(path.join(root, 'identity')),
  })
  registry.registerMany([
    // Mirror the main line: files stay in the workspace and the data directory.
    ...createFileTools(workspaceRoot, { extraRoots: [dataDir] }),
    ...createCodeTools(new CodeJobRunner(), workspaceRoot),
    ...createSystemTools({ brain, shortTerm, state: mainState(), inbox }),
    ...createTaskTools(new TaskStore(':memory:')),
  ])
  registry.registerMany(
    createBubbleTools({
      store,
      shortTerm,
      parentBrain: brain,
      fullRegistry: registry,
      systemPromptBuilder: builder,
      inbox,
      logsDir,
      workspaceRoot,
      toolScopes: codeJobToolScopes(),
    }),
  )
  return { registry, store, inbox, builder, shortTerm, workspaceRoot, logsDir, dataDir }
}

function spawn(harnessed: Harness, args: Record<string, unknown>): Promise<string> {
  return harnessed.registry.get('bubble_spawn')!.execute(args, {}) as Promise<string>
}

/** A tool-scope registry carrying the code-execution plugin's scope factory. */
function codeJobToolScopes(): ToolScopeRegistry {
  const toolScopes = new ToolScopeRegistry()
  toolScopes.registerFactory(createCodeExecScopeFactory())
  return toolScopes
}

function findByGoal(harnessed: Harness, goal: string): Bubble {
  const found = harnessed.store.listAll().find((bubble) => bubble.goal === goal)
  if (!found) throw new Error(`bubble not found: ${goal}`)
  return found
}

function toolResults(bubble: Bubble): Map<string, string> {
  return new Map(
    bubble.inner_messages
      .filter((message) => message.role === 'tool')
      .map((message) => [message.tool_call_id!, messageText(message)]),
  )
}

function mergeEvents(harnessed: Harness) {
  return harnessed.inbox.getPending().filter((event) => event.source === 'bubble')
}

describe('bubble workspace isolation', () => {
  it('runs a worktree bubble inside a real Git worktree and reports its diff', async () => {
    const root = initRepo('worktree')
    const logsDir = path.join(root, 'data', 'logs')
    const requests: LLMCompleteRequest[] = []
    const brain = makeBrain((req) => {
      requests.push(req)
      return reply('', [
        {
          id: 'w1',
          name: 'write_file',
          arguments: { path: 'bubble-note.txt', content: 'from bubble' },
        },
        {
          id: 'e1',
          name: 'execute_code',
          arguments: {
            language: 'node',
            code: "require('node:fs').writeFileSync('code-note.txt', 'from code')",
          },
        },
        { id: 'd1', name: 'bubble_done', arguments: { result: 'worktree work done' } },
      ])
    })
    const harnessed = harness(brain, root, { logsDir })
    const created = await spawn(harnessed, { goal: 'work in a worktree', workspace: 'worktree' })
    expect(created).toContain('worktree')
    const bubble = findByGoal(harnessed, 'work in a worktree')
    await bubble.promise

    expect(bubble.status).toBe('done')
    expect(bubble.workspace_mode).toBe('worktree')
    expect(bubble.workspace_branch).toBe(`bubble/${bubble.id}`)
    expect(path.resolve(bubble.workspace_path)).toBe(
      path.resolve(logsDir, 'bubbles', 'worktrees', bubble.id),
    )
    // File tools and code jobs both ran inside the worktree.
    expect(readFileSync(path.join(bubble.workspace_path, 'bubble-note.txt'), 'utf8')).toBe(
      'from bubble',
    )
    expect(readFileSync(path.join(bubble.workspace_path, 'code-note.txt'), 'utf8')).toBe(
      'from code',
    )
    // The main checkout stayed clean and the branch is reviewable from it.
    expect(existsSync(path.join(root, 'bubble-note.txt'))).toBe(false)
    expect(existsSync(path.join(root, 'code-note.txt'))).toBe(false)
    expect(git(root, 'status', '--short')).toBe('')
    expect(git(bubble.workspace_path, 'status', '--short')).toContain('bubble-note.txt')

    // The merge report names the branch, the worktree, and the change summary.
    const merge = mergeEvents(harnessed)[0]!.content
    expect(merge).toContain(`bubble/${bubble.id}`)
    expect(merge).toContain(bubble.workspace_path)
    expect(merge).toContain('bubble-note.txt')
    expect(merge).toContain('code-note.txt')
    expect(bubble.workspace_diff_stat).toContain('bubble-note.txt')
    expect(bubble.workspace_diff_stat).toContain('code-note.txt')
    // The worktree is kept because it contains real work.
    expect(existsSync(bubble.workspace_path)).toBe(true)

    // The isolated workspace is removable on demand.
    expect(
      cleanupBubbleWorkspace({
        bubbleId: bubble.id,
        mode: bubble.workspace_mode,
        path: bubble.workspace_path,
        branch: bubble.workspace_branch,
        base: bubble.workspace_base,
        repo: bubble.workspace_repo,
        logsDir,
      }),
    ).toBe(true)
    expect(existsSync(bubble.workspace_path)).toBe(false)
    expect(git(root, 'branch', '--list', `bubble/${bubble.id}`)).toBe('')
  })

  it('removes an empty worktree and its branch automatically', async () => {
    const root = initRepo('worktree-empty')
    const logsDir = path.join(root, 'data', 'logs')
    const brain = makeBrain(() => done('nothing changed'))
    const harnessed = harness(brain, root, { logsDir })
    await spawn(harnessed, { goal: 'leave the worktree clean', workspace: 'worktree' })
    const bubble = findByGoal(harnessed, 'leave the worktree clean')
    await bubble.promise

    expect(bubble.status).toBe('done')
    expect(bubble.workspace_mode).toBe('worktree')
    expect(bubble.workspace_diff_stat).toBe(tr('tool_result.bubble.workspace_clean'))
    expect(existsSync(bubble.workspace_path)).toBe(false)
    expect(git(root, 'branch', '--list', `bubble/${bubble.id}`)).toBe('')
    expect(git(root, 'worktree', 'list')).not.toContain(bubble.workspace_path)
  })

  it('removes a cancelled worktree even after it wrote files', async () => {
    const root = initRepo('worktree-cancel')
    const logsDir = path.join(root, 'data', 'logs')
    const brain = makeBrain(() =>
      reply('', [
        { id: 'w1', name: 'write_file', arguments: { path: 'partial.txt', content: 'partial' } },
        { id: 'w2', name: 'bubble_wait_input', arguments: { timeout_seconds: 60 } },
      ]),
    )
    const harnessed = harness(brain, root, { logsDir })
    await spawn(harnessed, { goal: 'cancel a dirty worktree', workspace: 'worktree' })
    const bubble = findByGoal(harnessed, 'cancel a dirty worktree')
    await vi.waitFor(() => expect(bubble.status).toBe('waiting'))
    expect(existsSync(path.join(bubble.workspace_path, 'partial.txt'))).toBe(true)

    harnessed.store.cancel(bubble.id)
    await bubble.promise

    expect(bubble.status).toBe('cancelled')
    expect(existsSync(bubble.workspace_path)).toBe(false)
    expect(git(root, 'branch', '--list', `bubble/${bubble.id}`)).toBe('')
    expect(git(root, 'worktree', 'list')).not.toContain(bubble.workspace_path)
  })

  it('sweeps an orphaned worktree whose bubble snapshot no longer exists', () => {
    const root = initRepo('orphan')
    const logsDir = path.join(root, 'data', 'logs')
    const workspace = prepareBubbleWorkspace({
      bubbleId: 'bbl_orphan',
      mode: 'worktree',
      workspaceRoot: root,
      logsDir,
    })
    writeFileSync(path.join(workspace.path, 'orphan.txt'), 'left behind', 'utf8')

    expect(cleanupOrphanedBubbleWorkspaces({ logsDir, knownBubbleIds: new Set() })).toBe(1)
    expect(existsSync(workspace.path)).toBe(false)
    expect(git(root, 'branch', '--list', 'bubble/bbl_orphan')).toBe('')
  })

  it('rejects workspace=worktree outside a Git repository in both locales', async () => {
    const root = tempDir('not-a-repo')
    const logsDir = path.join(root, 'data', 'logs')
    const brain = makeBrain(() => done('never reached'))
    const harnessed = harness(brain, root, { logsDir })

    const zhError = await spawn(harnessed, { goal: 'not a repo', workspace: 'worktree' }).catch(
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    )
    expect(zhError).toContain(root)
    expect(zhError).toContain("workspace='worktree'")
    expect(zhError).toMatch(/git/i)

    const enError = await withLocale('en', () =>
      spawn(harnessed, { goal: 'not a repo in english', workspace: 'worktree' }).catch(
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      ),
    )
    expect(enError).toContain('requires a Git repository')
    expect(enError).not.toBe(zhError)
  })

  it('isolates a tempdir bubble, reports its output path, and cleans up cancelled or empty dirs', async () => {
    const root = tempDir('tempdir')
    const logsDir = path.join(root, 'data', 'logs')
    const dataDir = path.join(root, 'data')
    const brain = makeBrain((req) => {
      switch (callerGoal(req)) {
        case 'tempdir with output':
          return reply('', [
            {
              id: 'w1',
              name: 'write_file',
              arguments: { path: 'artifact.txt', content: 'temp output' },
            },
            { id: 'd1', name: 'bubble_done', arguments: { result: 'temp done' } },
          ])
        case 'tempdir cancelled':
          return reply('', [
            {
              id: 'w2',
              name: 'write_file',
              arguments: { path: 'partial.txt', content: 'partial' },
            },
            { id: 'w3', name: 'bubble_wait_input', arguments: { timeout_seconds: 60 } },
          ])
        default:
          return done('empty temp')
      }
    })
    const harnessed = harness(brain, root, { logsDir })

    await spawn(harnessed, { goal: 'tempdir with output', workspace: 'tempdir' })
    const kept = findByGoal(harnessed, 'tempdir with output')
    await kept.promise
    expect(kept.status).toBe('done')
    expect(kept.workspace_mode).toBe('tempdir')
    expect(path.resolve(kept.workspace_path)).toBe(path.resolve(logsDir, 'bubbles', 'tmp', kept.id))
    expect(readFileSync(path.join(kept.workspace_path, 'artifact.txt'), 'utf8')).toBe('temp output')
    expect(existsSync(path.join(root, 'artifact.txt'))).toBe(false)
    expect(mergeEvents(harnessed)[0]!.content).toContain(kept.workspace_path)

    await spawn(harnessed, { goal: 'tempdir cancelled', workspace: 'tempdir' })
    const cancelled = findByGoal(harnessed, 'tempdir cancelled')
    await vi.waitFor(() => expect(cancelled.status).toBe('waiting'))
    harnessed.store.cancel(cancelled.id)
    await cancelled.promise
    expect(cancelled.status).toBe('cancelled')
    expect(existsSync(cancelled.workspace_path)).toBe(false)

    await spawn(harnessed, { goal: 'tempdir empty', workspace: 'tempdir' })
    const empty = findByGoal(harnessed, 'tempdir empty')
    await empty.promise
    expect(empty.status).toBe('done')
    expect(existsSync(empty.workspace_path)).toBe(false)

    // Nothing leaked into the main workspace or the data root itself.
    expect(existsSync(path.join(dataDir, 'artifact.txt'))).toBe(false)
  })

  it('rejects an unknown workspace mode', async () => {
    const root = tempDir('bad-mode')
    const brain = makeBrain(() => done('never reached'))
    const harnessed = harness(brain, root)
    await expect(spawn(harnessed, { goal: 'bad workspace', workspace: 'sandbox' })).rejects.toThrow(
      tr('tool_result.bubble.workspace_invalid', {
        value: 'sandbox',
        modes: 'shared, worktree, tempdir',
      }),
    )
  })
})

describe('bounded nested bubble tree', () => {
  it('forks the parent short-term memory, routes the child result to the parent, and caps depth', async () => {
    const root = tempDir('nested')
    const logsDir = path.join(root, 'data', 'logs')
    const requests: LLMCompleteRequest[] = []
    let parentTurns = 0
    let childRequest: LLMCompleteRequest | null = null
    const brain = makeBrain((req) => {
      requests.push(req)
      const goal = callerGoal(req)
      if (goal === 'child task') {
        childRequest = req
        return reply('', [
          { id: 'g1', name: 'bubble_spawn', arguments: { goal: 'a grandchild' } },
          { id: 'g2', name: 'bubble_done', arguments: { result: 'child result' } },
        ])
      }
      if (goal === 'parent task') {
        parentTurns += 1
        if (parentTurns === 1) {
          return reply('PARENT-STM-MARKER', [
            { id: 'c1', name: 'bubble_spawn', arguments: { goal: 'child task', wait: true } },
            { id: 'c2', name: 'bubble_cancel', arguments: { bubble_id: 'bbl_other' } },
            { id: 'c3', name: 'bubble_wait', arguments: { bubble_ids: ['bbl_other'] } },
          ])
        }
        return reply('', [
          { id: 'c4', name: 'bubble_done', arguments: { result: 'parent result' } },
        ])
      }
      return reply('main answer')
    })
    const shortTerm = new ShortTermMemory(':memory:')
    shortTerm.append({ role: 'user', content: 'MAIN-THREAD-ONLY', source: 'rest' })
    const harnessed = harness(brain, root, { logsDir, shortTerm })

    // Record what the main thread actually sends on its own first request.
    const systemPrompt = harnessed.builder.build()
    await brain.think(
      [{ role: 'user', content: 'main turn', timestamp: new Date().toISOString() }],
      systemPrompt,
      undefined,
      harnessed.registry.definitions({ modelHasVision: true }),
      'main',
    )

    await spawn(harnessed, { goal: 'parent task' })
    const parent = findByGoal(harnessed, 'parent task')
    await parent.promise
    const child = findByGoal(harnessed, 'child task')
    await child.promise

    // The main request and the parent's first request remain byte-identical.
    const mainRequest = requests[0]!
    const parentRequest = requests[1]!
    expect(parentRequest.systemPrompt).toBe(mainRequest.systemPrompt)
    expect(JSON.stringify(parentRequest.tools)).toBe(JSON.stringify(mainRequest.tools))

    expect(parent.status).toBe('done')
    expect(child.status).toBe('done')
    expect([parent.parent_id, parent.root_id, parent.depth]).toEqual([null, parent.id, 1])
    expect([child.parent_id, child.root_id, child.depth]).toEqual([parent.id, parent.id, 2])
    expect(harnessed.store.listChildren(parent.id).map((bubble) => bubble.id)).toEqual([child.id])
    expect(harnessed.store.isDescendantOf(child.id, parent.id)).toBe(true)
    expect(harnessed.store.isDescendantOf(parent.id, child.id)).toBe(false)

    // The child forked the parent's live short-term memory: it sees both the
    // parent's assistant marker and the main-line message, not the main stm.
    expect(childRequest).not.toBeNull()
    const childText = childRequest!.messages.map(messageText).join('\n')
    expect(childText).toContain('PARENT-STM-MARKER')
    expect(childText).toContain('MAIN-THREAD-ONLY')

    const parentResults = toolResults(parent)
    expect(parentResults.get('c1')).toContain('child task')
    expect(parentResults.get('c2')).toBe(
      tr('tools.framework.execution_error', {
        error: tr('tool_result.bubble.not_descendant', { id: 'bbl_other' }),
      }),
    )
    expect(parentResults.get('c3')).toBe(
      tr('tools.framework.execution_error', {
        error: tr('tool_result.bubble.not_descendant', { id: 'bbl_other' }),
      }),
    )
    expect(parentResults.get('c4')).toBe(tr('bubble.completed', { id: parent.id }))

    // The second-level child cannot spawn a third level.
    const childResults = toolResults(child)
    expect(childResults.get('g1')).toBe(tr('bubble.depth_limit_spawn', { max: BUBBLE_MAX_DEPTH }))

    // The child's report was drained by the parent's next cycle, so the parent
    // saw it and only the parent merged into the main line.
    expect(parent.inbox).toHaveLength(0)
    const parentSecond = requests.at(-1)!
    const parentSecondText = parentSecond.messages.map(messageText).join('\n')
    expect(parentSecondText).toContain('child result')
    expect(parentSecondText).toContain(child.id)
    const merges = mergeEvents(harnessed)
    expect(merges).toHaveLength(1)
    expect(merges[0]!.content).toContain(parent.id)
    expect(merges[0]!.content).not.toContain(child.id)
    expect(harnessed.store.listActive()).toHaveLength(0)

    // Tree and workspace fields reach every state surface.
    expect(bubbleToDict(child)).toMatchObject({
      parent_id: parent.id,
      root_id: parent.id,
      depth: 2,
      workspace_mode: 'shared',
      workspace_path: harnessed.workspaceRoot,
    })
    const check = await harnessed.registry.invoke('check1', 'bubble_check', { bubble_id: child.id })
    expect(check.content).toContain(
      tr('tool_result.bubble.check_tree', {
        depth: 2,
        parent: parent.id,
        root: parent.id,
      }),
    )
    const summary = completedBubbleSummaries(path.join(logsDir, 'bubbles')).find(
      (item) => item.id === child.id,
    )!
    expect(summary).toMatchObject({
      parent_id: parent.id,
      root_id: parent.id,
      depth: 2,
      workspace_mode: 'shared',
    })
  })

  it("refreshes only a nested bubble's own identity when a checkpoint raises its budget", async () => {
    const root = tempDir('nested-identity')
    const logsDir = path.join(root, 'data', 'logs')
    const requests: LLMCompleteRequest[] = []
    const turns = new Map<string, number>()
    const brain = makeBrain((req) => {
      requests.push(req)
      const goal = callerGoal(req)
      const turn = (turns.get(goal) ?? 0) + 1
      turns.set(goal, turn)
      if (goal === 'budgeted child') {
        return turn === 1
          ? reply('', [
              {
                id: 'k1',
                name: 'bubble_done',
                arguments: { result: 'midway', checkpoint: true },
              },
            ])
          : done('child finished')
      }
      if (goal === 'budget parent') {
        return turn === 1
          ? reply('', [
              {
                id: 'c1',
                name: 'bubble_spawn',
                arguments: { goal: 'budgeted child', max_cycles: 2, wait: true },
              },
            ])
          : done('parent finished')
      }
      return reply('main answer')
    })
    const harnessed = harness(brain, root, { logsDir })

    await spawn(harnessed, { goal: 'budget parent' })
    const parent = findByGoal(harnessed, 'budget parent')
    await parent.promise
    const child = findByGoal(harnessed, 'budgeted child')
    await child.promise

    expect([parent.status, child.status]).toEqual(['done', 'done'])
    expect([child.initial_max_cycles, child.max_cycles]).toEqual([2, 4])

    // The child forksed the parent's memory, so its context holds two identity
    // messages. The checkpoint raised its own budget; the forked parent identity
    // is shared with the parent's live memory and must stay untouched.
    const childRequests = requests.filter((req) => callerGoal(req) === 'budgeted child')
    expect(childRequests).toHaveLength(2)
    expect(
      childRequests[0]!.messages
        .filter((message) => message.pin_id === 'bubble_identity')
        .map(messageText),
    ).toEqual([
      tr('bubble.identity', {
        id: parent.id,
        goal: 'budget parent',
        max_cycles: 10,
        owner: 'main',
        external: tr('bubble.unbound'),
      }),
      tr('bubble.identity', {
        id: child.id,
        goal: 'budgeted child',
        max_cycles: 2,
        owner: `bubble:${parent.id}`,
        external: tr('bubble.unbound'),
      }) +
        tr('bubble.nested_identity', {
          parent: parent.id,
          depth: 2,
          max_depth: BUBBLE_MAX_DEPTH,
        }),
    ])
    expect(
      childRequests[1]!.messages
        .filter((message) => message.pin_id === 'bubble_identity')
        .map(messageText),
    ).toEqual([
      tr('bubble.identity', {
        id: parent.id,
        goal: 'budget parent',
        max_cycles: 10,
        owner: 'main',
        external: tr('bubble.unbound'),
      }),
      tr('bubble.identity', {
        id: child.id,
        goal: 'budgeted child',
        max_cycles: 4,
        owner: `bubble:${parent.id}`,
        external: tr('bubble.unbound'),
      }) +
        tr('bubble.nested_identity', {
          parent: parent.id,
          depth: 2,
          max_depth: BUBBLE_MAX_DEPTH,
        }),
    ])
    expect(child.pinned_items.find((item) => item.pin_id === 'bubble_identity')?.content).toContain(
      tr('bubble.identity', {
        id: child.id,
        goal: 'budgeted child',
        max_cycles: 4,
        owner: `bubble:${parent.id}`,
        external: tr('bubble.unbound'),
      }),
    )

    const parentRequest = requests.filter((req) => callerGoal(req) === 'budget parent').at(-1)!
    const parentIdentities = parentRequest.messages.filter(
      (message) => message.pin_id === 'bubble_identity',
    )
    expect(parentIdentities).toHaveLength(1)
    expect(messageText(parentIdentities[0]!)).toContain(
      tr('bubble.identity', {
        id: parent.id,
        goal: 'budget parent',
        max_cycles: 10,
        owner: 'main',
        external: tr('bubble.unbound'),
      }),
    )
  })

  it('hides the depth-limit controls from a fresh second-level bubble', async () => {
    const root = tempDir('nested-fresh')
    const logsDir = path.join(root, 'data', 'logs')
    const requests: LLMCompleteRequest[] = []
    const brain = makeBrain((req) => {
      requests.push(req)
      const goal = callerGoal(req)
      if (goal === 'fresh child') return done('fresh child done')
      return reply('', [
        {
          id: 'f1',
          name: 'bubble_spawn',
          arguments: { goal: 'fresh child', context_mode: 'fresh', wait: true },
        },
        { id: 'f2', name: 'bubble_done', arguments: { result: 'fresh parent done' } },
      ])
    })
    const harnessed = harness(brain, root, { logsDir })
    await spawn(harnessed, { goal: 'fresh parent' })
    const freshParent = findByGoal(harnessed, 'fresh parent')
    await freshParent.promise
    const freshChild = findByGoal(harnessed, 'fresh child')
    await freshChild.promise

    const childRequest = requests.find((req) => callerGoal(req) === 'fresh child')!
    const childTools = (childRequest.tools ?? []).map((tool) => tool.name)
    expect(childTools).not.toContain('bubble_spawn')
    expect(childTools).not.toContain('bubble_wait')
    expect(childTools).not.toContain('bubble_cancel')
    expect(freshChild.status).toBe('done')
  })

  it('cascades cancellation from a parent to active descendants', async () => {
    const root = tempDir('cascade')
    const logsDir = path.join(root, 'data', 'logs')
    const brain = makeBrain((req) => {
      const goal = callerGoal(req)
      if (goal === 'cascade child') {
        return reply('', [
          { id: 'w1', name: 'bubble_wait_input', arguments: { timeout_seconds: 60 } },
        ])
      }
      return reply('', [
        { id: 's1', name: 'bubble_spawn', arguments: { goal: 'cascade child' } },
        { id: 'w2', name: 'bubble_wait_input', arguments: { timeout_seconds: 60 } },
      ])
    })
    const harnessed = harness(brain, root, { logsDir })
    await spawn(harnessed, { goal: 'cascade parent' })
    const parent = findByGoal(harnessed, 'cascade parent')
    await vi.waitFor(() => expect(parent.status).toBe('waiting'))
    const child = findByGoal(harnessed, 'cascade child')
    await vi.waitFor(() => expect(child.status).toBe('waiting'))

    harnessed.store.cancel(parent.id)
    expect(child.status).toBe('cancelled')
    expect(child.controller.signal.aborted).toBe(true)
    await parent.promise
    await child.promise
    expect(parent.status).toBe('cancelled')
    expect(child.status).toBe('cancelled')
    expect(harnessed.store.listActive()).toHaveLength(0)
  })

  it('reclaims still-active children when the parent ends early', async () => {
    const root = tempDir('early-end')
    const logsDir = path.join(root, 'data', 'logs')
    const brain = makeBrain((req) => {
      if (callerGoal(req) === 'orphan child') {
        return reply('', [
          { id: 'w1', name: 'bubble_wait_input', arguments: { timeout_seconds: 60 } },
        ])
      }
      return reply('', [
        { id: 's1', name: 'bubble_spawn', arguments: { goal: 'orphan child' } },
        { id: 'd1', name: 'bubble_done', arguments: { result: 'parent finished early' } },
      ])
    })
    const harnessed = harness(brain, root, { logsDir })
    await spawn(harnessed, { goal: 'parent ends early' })
    const parent = findByGoal(harnessed, 'parent ends early')
    await parent.promise
    const child = findByGoal(harnessed, 'orphan child')
    await child.promise

    expect(parent.status).toBe('done')
    expect(child.status).toBe('cancelled')
    expect(child.controller.signal.aborted).toBe(true)
    expect(harnessed.store.listActive()).toHaveLength(0)
  })

  it('reports the depth-limit and non-descendant messages in English', async () => {
    const root = tempDir('english')
    const logsDir = path.join(root, 'data', 'logs')
    const brain = makeBrain((req) => {
      const goal = callerGoal(req)
      if (goal === 'english child') {
        return reply('', [
          { id: 'g1', name: 'bubble_spawn', arguments: { goal: 'english grandchild' } },
          { id: 'd1', name: 'bubble_done', arguments: { result: 'english child done' } },
        ])
      }
      return reply('', [
        { id: 'c1', name: 'bubble_spawn', arguments: { goal: 'english child', wait: true } },
        { id: 'c2', name: 'bubble_cancel', arguments: { bubble_id: 'bbl_other' } },
        { id: 'd2', name: 'bubble_done', arguments: { result: 'english parent done' } },
      ])
    })
    const harnessed = harness(brain, root, { logsDir })

    const outputs = await withLocale('en', async () => {
      await spawn(harnessed, { goal: 'english parent' })
      const parent = findByGoal(harnessed, 'english parent')
      await parent.promise
      const child = findByGoal(harnessed, 'english child')
      await child.promise
      return { parent: toolResults(parent), child: toolResults(child) }
    })

    expect(outputs.child.get('g1')).toBe(
      withLocale('en', () => tr('bubble.depth_limit_spawn', { max: BUBBLE_MAX_DEPTH })),
    )
    expect(outputs.parent.get('c2')).toBe(
      withLocale('en', () =>
        tr('tools.framework.execution_error', {
          error: tr('tool_result.bubble.not_descendant', { id: 'bbl_other' }),
        }),
      ),
    )
    expect(outputs.parent.get('c2')).not.toBe(
      tr('tools.framework.execution_error', {
        error: tr('tool_result.bubble.not_descendant', { id: 'bbl_other' }),
      }),
    )
  })
})
