import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { withLocale } from '@coworker/i18n'
import { FileMemoryStore, MemoryEngine, NoopEmbedder } from '@coworker/memory'
import {
  Brain,
  BubbleMiniLoop,
  BubbleStore,
  createBubbleTools,
  createMainCommunicateAdapter,
  createSpriteTools,
  createSystemTools,
  createTaskTools,
  Identity,
  InboxWatcher,
  MockLLMProvider,
  prepareBubbleWorkspace,
  rememberSpriteWebChatParticipant,
  ShortTermMemory,
  SpriteManager,
  SystemPromptBuilder,
  TaskStore,
  ToolRegistry,
  tr,
  type AgentState,
  type Bubble,
  type ConnectionSummary,
  type LLMCompleteRequest,
  type SpriteHandle,
} from '../src/index.js'
import { CodeJobRunner, createCodeTools } from '../../../plugins/tool-code-exec/src/index.js'
import type { CommunicateDispatchRequest } from '../src/tools/communicateTools.js'
import type { Tool } from '../src/tools/registry.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-sprite-promote-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function initRepo(prefix = 'repo'): string {
  const root = tempDir(prefix)
  const git = (args: string[]) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  git(['init', '-b', 'main'])
  git(['config', 'user.email', 'sprite@example.com'])
  git(['config', 'user.name', 'Sprite Test'])
  git(['config', 'commit.gpgsign', 'false'])
  writeFileSync(path.join(root, '.gitignore'), '/data\n', 'utf8')
  writeFileSync(path.join(root, 'main.txt'), 'main\n', 'utf8')
  git(['add', '-A'])
  git(['commit', '-m', 'init'])
  return root
}

function gitOutput(root: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function makeBrain(responder: ConstructorParameters<typeof MockLLMProvider>[2]): Brain {
  const brain = new Brain('mock', 'm1', { retryBackoffMs: 0, messageTimePrefix: false })
  brain.registerProvider(new MockLLMProvider('mock', 'm1', responder, { models: ['m1'] }))
  return brain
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

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition was not reached before the timeout')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

interface Harness {
  root: string
  dataDir: string
  logsDir: string
  memory: MemoryEngine
  brain: Brain
  requests: LLMCompleteRequest[]
  inbox: InboxWatcher
  manager: SpriteManager
  store: BubbleStore
  registry: ToolRegistry
  externalCalls: CommunicateDispatchRequest[]
  externalExtraSupported: boolean
}

async function harness(
  options: {
    root?: string
    startLoops?: boolean
    externalExtraSupported?: boolean
    externalConnections?: ConnectionSummary[]
    brain?: Brain
    requests?: LLMCompleteRequest[]
  } = {},
): Promise<Harness> {
  const root = options.root ?? tempDir('root')
  const dataDir = path.join(root, 'data')
  const logsDir = path.join(dataDir, 'logs')
  mkdirSync(logsDir, { recursive: true })
  const requests = options.requests ?? []
  const brain =
    options.brain ??
    makeBrain((request) => {
      requests.push(request)
      return 'Acknowledged.'
    })
  const memory = new MemoryEngine({
    store: new FileMemoryStore(path.join(dataDir, 'memory')),
    embedder: new NoopEmbedder(),
  })
  await memory.init()
  cleanups.push(async () => memory.close())

  const inbox = new InboxWatcher()
  const externalCalls: CommunicateDispatchRequest[] = []
  const externalExtraSupported = options.externalExtraSupported ?? true
  const manager = new SpriteManager({
    dataDir,
    brain,
    memory,
    workspaceRoot: root,
    hostName: 'Main',
    locale: 'zh-CN',
    maxActiveSprites: 10,
    startLoops: options.startLoops ?? false,
    messaging: {
      mainInbox: inbox,
      external: {
        send: async (request) => {
          externalCalls.push(request)
          return 'sent'
        },
        supportsMessageExtra: () => externalExtraSupported,
        listConnections: () => options.externalConnections ?? [],
      },
    },
  })
  cleanups.push(async () => manager.stopAll())

  const store = new BubbleStore({
    maxConcurrent: 20,
    logsDir,
    workspaceRoot: root,
    stateDir: path.join(logsDir, 'bubbles', 'state'),
  })
  const registry = new ToolRegistry()
  for (const tool of createSpriteTools({ manager, bubbles: store })) {
    registry.register(tool)
  }
  return {
    root,
    dataDir,
    logsDir,
    memory,
    brain,
    requests,
    inbox,
    manager,
    store,
    registry,
    externalCalls,
    externalExtraSupported,
  }
}

/** The former sprite tools are now actions of the one `sprite` tool. */
const SPRITE_TOOL_ACTIONS: Record<string, string> = {
  bubble_promote: 'promote',
  sprite_create: 'create',
  sprite_list: 'list',
  sprite_archive: 'archive',
  sprite_unarchive: 'unarchive',
  sprite_authorize: 'authorize',
}

async function runTool(
  h: Harness,
  name: string,
  args: Record<string, unknown> = {},
): Promise<string> {
  const action = SPRITE_TOOL_ACTIONS[name]
  const toolName = action ? 'sprite' : name
  const toolArgs: Record<string, unknown> = action ? { ...args, action } : args
  // `sprite_authorize` used an `action` of its own; the unified tool calls it `permission`.
  if (name === 'sprite_authorize' && typeof args['action'] === 'string') {
    toolArgs['permission'] = args['action']
  }
  const tool = h.registry.get(toolName)
  if (!tool) throw new Error(`tool ${toolName} is not registered`)
  const result = await tool.execute(toolArgs, {})
  return typeof result === 'string' ? result : result.content
}

async function sendAsSprite(sprite: SpriteHandle, args: Record<string, unknown>): Promise<string> {
  const tool = sprite.runtime.tools.get('communicate')
  if (!tool) throw new Error('sprite communicate tool is not registered')
  const result = await tool.execute(args, {})
  return typeof result === 'string' ? result : result.content
}

function createBubble(h: Harness, goal: string, extra: Partial<Bubble> = {}): Bubble {
  const created = h.store.create({
    goal,
    forkedContext: [{ role: 'user', content: 'original main context', source: 'rest' }],
    maxCycles: 5,
    provider: 'mock',
    model: 'm1',
    thinking: false,
  })
  if (typeof created === 'string') throw new Error(created)
  Object.assign(created, extra)
  return created
}

function toolResultMap(bubble: Bubble): Map<string, string> {
  return new Map(
    bubble.inner_messages
      .filter((message) => message.role === 'tool')
      .map((message) => [
        message.tool_call_id!,
        typeof message.content === 'string'
          ? message.content
          : message.content.map((block) => String(block['text'] ?? '')).join('\n'),
      ]),
  )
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

describe('bubble promotion', () => {
  it('promotes a finished bubble and inherits its context, palaces, participant, and result', async () => {
    const h = await harness()
    const bubble = createBubble(h, 'finished research', {
      palaces: ['ocean'],
      participant_id: 'wecom:group:proj1',
      status: 'done',
      result: 'research result',
      partial_results: ['partial finding'],
      inner_messages: [
        { role: 'assistant', content: 'inner finding', timestamp: new Date().toISOString() },
      ],
      finished_at: new Date(),
    })
    h.store.markDone(bubble)

    const message = await runTool(h, 'bubble_promote', {
      bubble_id: bubble.id,
      name: 'Reef Researcher',
      role: 'Studies reef conditions',
      system_prompt_overlay: 'Cite measurements.',
      palaces: ['reef'],
      transfer_participant: true,
    })
    const sprite = h.manager.list().find((manifest) => manifest.name === 'Reef Researcher')
    expect(sprite).toBeDefined()
    expect(message).toContain(sprite!.id)
    expect(message).toContain(`sprite:${sprite!.id}`)

    expect(bubble.status).toBe('promoted')
    expect(bubble.promoted_sprite_id).toBe(sprite!.id)
    expect(bubble.isTerminal()).toBe(true)
    expect(h.store.listActive()).toHaveLength(0)
    expect(sprite).toMatchObject({
      role: 'Studies reef conditions',
      system_prompt_overlay: 'Cite measurements.',
      palaces: ['ocean', 'reef'],
      authorized_participants: ['wecom:group:proj1'],
      promoted_from_bubble_id: bubble.id,
    })

    const snapshot = readJson<Record<string, unknown>>(
      path.join(h.logsDir, 'bubbles', 'state', `${bubble.id}.state.json`),
    )
    expect(snapshot['status']).toBe('promoted')
    expect(snapshot['promoted_sprite_id']).toBe(sprite!.id)

    const handle = h.manager.get(sprite!.id)!
    const seeded = handle.runtime.shortTerm
      .all()
      .map((item) => (typeof item.content === 'string' ? item.content : ''))
      .join('\n')
    expect(seeded).toContain('inner finding')
    expect(seeded).toContain('research result')
    expect(seeded).toContain('partial finding')

    const resume = h.store.resume(bubble.id, { additionalCycles: 1, maxCyclesCap: 50 })
    expect(typeof resume).toBe('string')
    expect(resume).toContain(`sprite:${sprite!.id}`)
  })

  it('stops a running worktree bubble safely and keeps its worktree for the sprite', async () => {
    const root = initRepo('worktree')
    const h = await harness({ root })
    const workspace = prepareBubbleWorkspace({
      bubbleId: 'bbl_promote_worktree',
      mode: 'worktree',
      workspaceRoot: root,
      logsDir: h.logsDir,
    })
    const bubble = createBubble(h, 'running worktree research', {
      palaces: ['ocean'],
      workspace_mode: 'worktree',
      workspace_path: workspace.path,
      workspace_branch: workspace.branch,
      workspace_base: workspace.base,
      workspace_repo: workspace.repo,
    })
    h.store.saveSnapshot(bubble)

    let startedResolve!: () => void
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve
    })
    const waitTool: Tool = {
      definition: {
        name: 'test_hold',
        description: 'test wait tool',
        parameters: { type: 'object', properties: {}, required: [] },
      },
      execute: async () => {
        startedResolve()
        return new Promise<string>((resolve) => {
          bubble.controller.signal.addEventListener('abort', () => resolve('stopped'), {
            once: true,
          })
        })
      },
    }
    const loopRegistry = new ToolRegistry()
    loopRegistry.register(waitTool)
    const loopBrain = makeBrain((request) => {
      h.requests.push(request)
      return reply('', [{ id: 'wait1', name: 'test_hold', arguments: { reason: 'hold' } }])
    })
    bubble.brain = loopBrain.cloneForBubble({ thinking: false })
    bubble.promise = new BubbleMiniLoop({
      bubble,
      brain: bubble.brain,
      toolRegistry: loopRegistry,
      systemPrompt: 'SYS',
      bubbleStore: h.store,
      inboxWatcher: h.inbox,
      logsDir: h.logsDir,
    }).run()
    await started
    writeFileSync(path.join(workspace.path, 'preserved.txt'), 'preserved work', 'utf8')

    const message = await runTool(h, 'bubble_promote', {
      bubble_id: bubble.id,
      name: 'Worktree Keeper',
      role: 'Keeps the worktree alive',
      transfer_workspace: true,
    })
    await bubble.promise
    const sprite = h.manager.list().find((manifest) => manifest.name === 'Worktree Keeper')!
    expect(message).toContain(sprite.id)

    expect(bubble.status).toBe('promoted')
    expect(existsSync(workspace.path)).toBe(true)
    expect(readFileSync(path.join(workspace.path, 'preserved.txt'), 'utf8')).toBe('preserved work')
    expect(gitOutput(root, 'branch', '--list', workspace.branch)).toContain(workspace.branch)
    expect(gitOutput(root, 'worktree', 'list').replaceAll('\\', '/')).toContain(
      workspace.path.replaceAll('\\', '/'),
    )
    expect(sprite.workspace_path).toBe(path.resolve(workspace.path))
    expect(sprite.promoted_from_bubble_id).toBe(bubble.id)

    const snapshot = readJson<Record<string, unknown>>(
      path.join(h.logsDir, 'bubbles', 'state', `${bubble.id}.state.json`),
    )
    expect(snapshot['status']).toBe('promoted')
    expect(snapshot['workspace_path']).toBe(workspace.path)
    expect(h.store.resume(bubble.id, { additionalCycles: 1, maxCyclesCap: 50 })).toContain(
      `sprite:${sprite.id}`,
    )
  })

  it('rejects subconscious, cancelled, and already-promoted bubbles', async () => {
    const h = await harness()
    const subconscious = h.store.create({
      goal: 'silent reflection',
      forkedContext: [],
      maxCycles: 2,
      mode: 'explore',
    })
    if (typeof subconscious === 'string') throw new Error(subconscious)
    await expect(
      runTool(h, 'bubble_promote', {
        bubble_id: subconscious.id,
        name: 'Silent',
        role: 'Should not exist',
      }),
    ).rejects.toThrow(tr('tool_result.sprite.promotion_subconscious'))

    const cancelled = createBubble(h, 'cancelled work')
    h.store.cancel(cancelled.id)
    expect(cancelled.status).toBe('cancelled')
    await expect(
      runTool(h, 'bubble_promote', {
        bubble_id: cancelled.id,
        name: 'Cancelled',
        role: 'Should not exist',
      }),
    ).rejects.toThrow(tr('tool_result.sprite.promotion_cancelled'))

    const completed = createBubble(h, 'already promoted')
    completed.status = 'done'
    completed.result = 'done'
    h.store.markDone(completed)
    await runTool(h, 'bubble_promote', {
      bubble_id: completed.id,
      name: 'First Sprite',
      role: 'Only once',
    })
    await expect(
      runTool(h, 'bubble_promote', {
        bubble_id: completed.id,
        name: 'Second Sprite',
        role: 'Must be rejected',
      }),
    ).rejects.toThrow(/already|已升格/i)
  })
})

describe('sprite lifecycle tools', () => {
  it('creates, lists, archives, unarchives, and authorizes sprites', async () => {
    const h = await harness()
    const createdMessage = await runTool(h, 'sprite_create', {
      name: 'Archivist',
      role: 'Keeps shared records',
      system_prompt_overlay: 'Prefer primary sources.',
      palaces: ['records'],
      authorized_participants: ['wecom:group:proj1'],
    })
    const sprite = h.manager.list().find((manifest) => manifest.name === 'Archivist')!
    expect(createdMessage).toContain(`sprite:${sprite.id}`)
    expect(sprite).toMatchObject({
      role: 'Keeps shared records',
      palaces: ['records'],
      authorized_participants: ['wecom:group:proj1'],
      promoted_from_bubble_id: null,
    })

    const listed = await runTool(h, 'sprite_list')
    expect(listed).toContain(sprite.id)
    expect(listed).toContain('Archivist')
    expect(listed).toContain('Keeps shared records')
    expect(listed).toContain('records')
    expect(listed).toContain('wecom:group:proj1')
    expect(listed).toContain('active')

    const granted = await runTool(h, 'sprite_authorize', {
      sprite_id: sprite.id,
      action: 'grant',
      participant_id: 'wecom:group:beta',
    })
    expect(granted).toContain('wecom:group:beta')
    expect(h.manager.getManifest(sprite.id)!.authorized_participants).toEqual([
      'wecom:group:proj1',
      'wecom:group:beta',
    ])
    const promptWithGrant = h.manager.get(sprite.id)!.runtime.systemPromptBuilder!.build()
    expect(promptWithGrant).toContain('wecom:group:beta')

    const revoked = await runTool(h, 'sprite_authorize', {
      sprite_id: sprite.id,
      action: 'revoke',
      participant_id: 'wecom:group:beta',
    })
    expect(revoked).toContain('wecom:group:beta')
    expect(h.manager.getManifest(sprite.id)!.authorized_participants).toEqual(['wecom:group:proj1'])
    expect(h.manager.get(sprite.id)!.runtime.systemPromptBuilder!.build()).not.toContain(
      'wecom:group:beta',
    )

    await expect(
      runTool(h, 'sprite_authorize', {
        sprite_id: sprite.id,
        action: 'grant',
        participant_id: 'openai:control',
      }),
    ).rejects.toThrow(/control/)
    await expect(
      runTool(h, 'sprite_create', {
        name: 'Control Hatch',
        role: 'Must never exist',
        authorized_participants: ['openai:control'],
      }),
    ).rejects.toThrow(/control/)
    expect(h.manager.list().some((manifest) => manifest.name === 'Control Hatch')).toBe(false)

    const archived = await runTool(h, 'sprite_archive', { sprite_id: sprite.id })
    expect(archived).toContain(sprite.id)
    expect(h.manager.get(sprite.id)).toBeNull()
    expect(h.manager.getManifest(sprite.id)).toMatchObject({ status: 'archived' })
    expect(existsSync(path.join(h.dataDir, 'sprites', sprite.id, 'manifest.json'))).toBe(true)

    const unarchived = await runTool(h, 'sprite_unarchive', { sprite_id: sprite.id })
    expect(unarchived).toContain(sprite.id)
    const restored = h.manager.get(sprite.id)!
    expect(restored.manifest.status).toBe('active')
    expect(restored.runtime.systemPromptBuilder!.build()).toContain('Archivist')

    const names = restored.runtime.tools.definitions().map((definition) => definition.name)
    for (const forbidden of ['restart_self', 'sprite']) {
      expect(names).not.toContain(forbidden)
    }
    const blocked = await restored.runtime.tools.invoke('s1', 'sprite', { action: 'list' })
    expect(blocked.is_error).toBe(true)
    expect(blocked.content).toContain('sprite')
  })

  it('blocks the sprite tool inside an ordinary bubble, whatever action it asks for', async () => {
    const h = await harness()
    const shortTerm = new ShortTermMemory(':memory:')
    const builder = new SystemPromptBuilder({
      identity: new Identity(path.join(h.root, 'identity')),
    })
    h.registry.registerMany(
      createBubbleTools({
        store: h.store,
        shortTerm,
        parentBrain: h.brain,
        fullRegistry: h.registry,
        systemPromptBuilder: builder,
        inbox: h.inbox,
        logsDir: h.logsDir,
        workspaceRoot: h.root,
      }),
    )
    const bubble = createBubble(h, 'try to mutate sprites')
    const brain = makeBrain((request) => {
      h.requests.push(request)
      return reply('', [
        { id: 'l1', name: 'sprite', arguments: { action: 'list' } },
        { id: 'a1', name: 'sprite', arguments: { action: 'archive', sprite_id: 'spr_x' } },
        { id: 'u1', name: 'sprite', arguments: { action: 'unarchive', sprite_id: 'spr_x' } },
        { id: 'z1', name: 'sprite', arguments: { action: 'authorize' } },
        { id: 'd1', name: 'bubble_done', arguments: { result: 'blocked' } },
      ])
    })
    bubble.brain = brain.cloneForBubble({ thinking: false })
    bubble.promise = new BubbleMiniLoop({
      bubble,
      brain: bubble.brain,
      toolRegistry: h.registry,
      systemPrompt: builder.build(),
      bubbleStore: h.store,
      inboxWatcher: h.inbox,
      logsDir: h.logsDir,
      workspaceRoot: h.root,
    }).run()
    await bubble.promise

    const results = toolResultMap(bubble)
    // The tool stays visible so the forked prompt matches the main line's,
    // and every action is refused with the same reason.
    for (const id of ['l1', 'a1', 'u1', 'z1']) {
      expect(results.get(id)).toBe(tr('bubble.intercept_sprite'))
    }
    expect(h.manager.list()).toHaveLength(0)
  })
})

describe('internal sprite communicate routing', () => {
  it('routes main to a sleeping sprite, wakes it, and lists sprite addresses', async () => {
    const h = await harness({ startLoops: true })
    const sprite = h.manager.create({ name: 'Relay', role: 'Relays reports' })
    const adapter = createMainCommunicateAdapter({
      fallback: {
        send: async () => 'external',
        listConnections: () => [],
      },
      getRegistry: () => h.manager.messagingRegistry(),
    })

    const delivery = await adapter.send({
      participant_id: `sprite:${sprite.manifest.id}`,
      message: 'report from main',
      conversation_id: 'conv-1',
    })
    expect(delivery).toContain(sprite.manifest.id)
    await waitFor(() => h.requests.length >= 1)
    await waitFor(() => sprite.runtime.state.is_sleeping)
    const seeded = sprite.runtime.shortTerm
      .all()
      .map((message) => (typeof message.content === 'string' ? message.content : ''))
      .join('\n')
    expect(seeded).toContain('report from main')

    const connections = await adapter.listConnections()
    expect(connections.map((item) => item.participant_id)).toContain(`sprite:${sprite.manifest.id}`)
    expect(
      connections.find((item) => item.participant_id === `sprite:${sprite.manifest.id}`),
    ).toMatchObject({ channel: 'sprite', display_name: 'Relay', active: true })

    await expect(
      adapter.send({ participant_id: 'sprite:spr_missing', message: 'anyone?' }),
    ).rejects.toThrow(/not found|不存在/i)

    await h.manager.archive(sprite.manifest.id)
    await expect(
      adapter.send({ participant_id: `sprite:${sprite.manifest.id}`, message: 'still there?' }),
    ).rejects.toThrow(/archived|归档/i)
  })

  it('lists only the connections a sprite can actually reach', async () => {
    const externalConnections: ConnectionSummary[] = [
      { participant_id: 'wecom:group:allowed', channel: 'wecom', active: true },
      { participant_id: 'wecom:group:denied', channel: 'wecom', active: true },
      { participant_id: 'wecom:single:bound', channel: 'wecom', active: true },
      { participant_id: 'wecom:single:stranger', channel: 'wecom', active: true },
      { participant_id: 'w:guest', channel: 'stream', active: true },
      { participant_id: 'w:stranger', channel: 'stream', active: true },
      // Matches telegram:* in the allow-list, but a control address is never reachable.
      { participant_id: 'telegram:control', channel: 'telegram', active: true },
    ]
    const h = await harness({ externalConnections })
    const self = h.manager.create({
      name: 'Scoped Scout',
      role: 'Checks what it can reach',
      authorizedParticipants: ['wecom:group:allowed', 'telegram:*'],
    })
    const peer = h.manager.create({ name: 'Reachable Peer' })
    const retired = h.manager.create({ name: 'Archived Peer' })
    const selfId = self.manifest.id
    await h.manager.transferParticipant(
      selfId,
      { participant_id: 'wecom:single:bound' },
      {
        announce: false,
      },
    )
    rememberSpriteWebChatParticipant(h.dataDir, selfId, 'w:guest')
    await h.manager.archive(retired.manifest.id)
    // Even if a host connection list mistakenly contains internal addresses or
    // this sprite itself, those rows are not its outbound connections.
    externalConnections.push(
      { participant_id: `sprite:${selfId}`, channel: 'sprite', active: true },
      { participant_id: 'main', channel: 'sprite', active: true },
      { participant_id: `sprite:${peer.manifest.id}`, channel: 'sprite', active: true },
    )

    const tool = self.runtime.tools.get('list_connections')
    expect(tool).toBeDefined()
    const result = await tool!.execute({}, {})
    const listed = typeof result === 'string' ? result : result.content
    for (const visible of [
      'main',
      `sprite:${peer.manifest.id}`,
      'wecom:group:allowed',
      'wecom:single:bound',
      'w:guest',
    ]) {
      expect(listed).toContain(visible)
    }
    for (const hidden of [
      `sprite:${selfId}`,
      `sprite:${retired.manifest.id}`,
      'wecom:group:denied',
      'wecom:single:stranger',
      'w:stranger',
      'telegram:control',
    ]) {
      expect(listed).not.toContain(hidden)
    }
  })

  it('routes sprite to main with source=sprite and sprite to a peer', async () => {
    const h = await harness()
    const sender = h.manager.create({ name: 'Sender', role: 'Sends' })
    const peer = h.manager.create({ name: 'Peer', role: 'Receives' })

    const toMain = await sendAsSprite(sender, {
      participant_id: 'main',
      message: 'hello main',
      conversation_id: 'conv-main',
    })
    expect(toMain).toContain(`sprite:${sender.manifest.id}`)
    const pending = h.inbox.getPending()
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({
      participant_id: `sprite:${sender.manifest.id}`,
      content: 'hello main',
      conversation_id: 'conv-main',
      source: 'sprite',
    })

    const toPeer = await sendAsSprite(sender, {
      participant_id: `sprite:${peer.manifest.id}`,
      message: 'hello peer',
    })
    expect(toPeer).toContain(peer.manifest.id)
    expect(peer.runtime.inboxWatcher.size).toBe(1)

    await expect(
      sendAsSprite(sender, {
        participant_id: `sprite:${sender.manifest.id}`,
        message: 'loopback',
      }),
    ).rejects.toThrow(/itself|自己/i)

    await expect(
      sendAsSprite(sender, {
        participant_id: 'sprite:spr_missing',
        message: 'missing',
      }),
    ).rejects.toThrow(/not found|不存在/i)

    await h.manager.archive(peer.manifest.id)
    await expect(
      sendAsSprite(sender, {
        participant_id: `sprite:${peer.manifest.id}`,
        message: 'archived',
      }),
    ).rejects.toThrow(/archived|归档/i)
  })
})

describe('external trust boundary', () => {
  it('keeps external messaging behind the allow-list with a mandatory sprite signature', async () => {
    const h = await harness()
    const sprite = h.manager.create({
      name: 'Courier',
      role: 'Delivers updates',
      authorizedParticipants: [],
    })

    await expect(
      sendAsSprite(sprite, {
        participant_id: 'wecom:group:proj1',
        message: 'not allowed yet',
      }),
    ).rejects.toThrow(/not authorized|未被授权/i)
    expect(h.externalCalls).toHaveLength(0)

    await runTool(h, 'sprite_authorize', {
      sprite_id: sprite.manifest.id,
      action: 'grant',
      participant_id: 'wecom:group:proj1',
    })
    const delivered = await sendAsSprite(sprite, {
      participant_id: 'wecom:group:proj1',
      message: 'status update',
    })
    expect(delivered).toBe('sent')
    expect(h.externalCalls).toHaveLength(1)
    expect(h.externalCalls[0]!.message).toBe(
      withLocale('zh-CN', () => tr('sprite.messaging.signature', { name: 'Courier' })) +
        'status update',
    )
    expect(h.externalCalls[0]!.extra).toBeUndefined()
    // Provenance travels as top-level actor fields, never as `extra.sprite`.
    expect(h.externalCalls[0]!.actor).toBe(`sprite:${sprite.manifest.id}`)
    expect(h.externalCalls[0]!.actor_name).toBe('Courier')

    const english = await withLocale('en', () =>
      sendAsSprite(sprite, {
        participant_id: 'wecom:group:proj1',
        message: 'english update',
      }),
    )
    expect(english).toBe('sent')
    expect(h.externalCalls[1]!.message).toBe(
      `${withLocale('en', () => tr('sprite.messaging.signature', { name: 'Courier' }))}english update`,
    )
    expect(h.externalCalls[1]!.message).toContain('✨ Sprite Courier:')

    // The signature is not duplicated when the text already carries it.
    await sendAsSprite(sprite, {
      participant_id: 'wecom:group:proj1',
      message: h.externalCalls[0]!.message,
    })
    expect(h.externalCalls[2]!.message).toBe(h.externalCalls[0]!.message)

    await runTool(h, 'sprite_authorize', {
      sprite_id: sprite.manifest.id,
      action: 'revoke',
      participant_id: 'wecom:group:proj1',
    })
    await expect(
      sendAsSprite(sprite, {
        participant_id: 'wecom:group:proj1',
        message: 'revoked',
      }),
    ).rejects.toThrow(/not authorized|未被授权/i)
  })

  it('permanently rejects host control channels even when the manifest lists them', async () => {
    const h = await harness()
    const sprite = h.manager.create({
      name: 'Control Probe',
      role: 'Must never control the host',
      authorizedParticipants: ['openai:control', 'weixin:control', 'wecom:group:proj1'],
    })
    for (const participant of ['openai:control', 'weixin:control']) {
      await expect(
        sendAsSprite(sprite, {
          participant_id: participant,
          message: 'take over',
        }),
      ).rejects.toThrow(/control/i)
    }
    expect(h.externalCalls).toHaveLength(0)
  })

  it('supports wildcard grants and omits extra metadata when the channel cannot carry it', async () => {
    const h = await harness({ externalExtraSupported: false })
    const sprite = h.manager.create({
      name: 'Wildcard',
      role: 'Handles project groups',
      authorizedParticipants: [],
    })
    await runTool(h, 'sprite_authorize', {
      sprite_id: sprite.manifest.id,
      action: 'grant',
      participant_id: 'wecom:group:*',
    })
    await sendAsSprite(sprite, {
      participant_id: 'wecom:group:proj1',
      message: 'group update',
    })
    expect(h.externalCalls).toHaveLength(1)
    expect(h.externalCalls[0]!.extra).toBeUndefined()
  })
})

describe('prefix cache regression', () => {
  it('keeps a fresh_start=false bubble byte-identical to the main line after sprite tools exist', async () => {
    const requests: LLMCompleteRequest[] = []
    let calls = 0
    const brain = makeBrain((request) => {
      requests.push(request)
      calls += 1
      return calls === 1 ? 'main reply' : done('fork complete')
    })
    const h = await harness({ brain, requests })
    const shortTerm = new ShortTermMemory(':memory:')
    shortTerm.append({ role: 'user', content: 'main context', source: 'test' })
    const builder = new SystemPromptBuilder({
      identity: new Identity(path.join(h.root, 'identity')),
    })
    h.registry.registerMany([
      ...createSystemTools({
        brain: h.brain,
        shortTerm,
        state: mainState(),
        inbox: h.inbox,
      }),
      ...createTaskTools(new TaskStore(':memory:')),
      ...createCodeTools(new CodeJobRunner(), h.root, { inbox: h.inbox }),
    ])
    h.registry.registerMany(
      createBubbleTools({
        store: h.store,
        shortTerm,
        parentBrain: h.brain,
        fullRegistry: h.registry,
        systemPromptBuilder: builder,
        inbox: h.inbox,
        logsDir: h.logsDir,
        workspaceRoot: h.root,
      }),
    )
    const systemPrompt = builder.build()
    await h.brain.think(
      [{ role: 'user', content: 'main turn', timestamp: new Date().toISOString() }],
      systemPrompt,
      undefined,
      h.registry.definitions({ modelHasVision: true }),
      'main',
    )
    const spawned = await h.registry.invoke('s1', 'bubble_spawn', { goal: 'fork check' })
    expect(spawned.is_error).toBe(false)
    const bubble = h.store.listAll().find((item) => item.goal === 'fork check')!
    await bubble.promise

    expect(bubble.fresh_start).toBe(false)
    expect(requests).toHaveLength(2)
    expect(requests[1]!.systemPrompt).toBe(requests[0]!.systemPrompt)
    expect(JSON.stringify(requests[1]!.tools)).toBe(JSON.stringify(requests[0]!.tools))
    expect((requests[1]!.tools ?? []).map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['sprite', 'bubble_check']),
    )
    expect((requests[1]!.tools ?? []).map((tool) => tool.name)).not.toContain('sprite_create')
  })
})
