import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { WireMessage } from '@coworker/contracts'
import {
  FileMemoryStore,
  MAIN_MEMORY_OWNER,
  MemoryEngine,
  NoopEmbedder,
  SHARED_MEMORY_OWNER,
  spriteMemoryOwner,
} from '@coworker/memory'
import {
  Brain,
  Identity,
  InboxWatcher,
  MockLLMProvider,
  PersonStore,
  SpriteManager,
  SpriteSystemPromptBuilder,
  ToolRegistry,
  createMemoryTools,
  spriteDirectory,
  spriteIdentityDir,
  spriteThinkingPath,
  type LLMCompleteRequest,
  type SpriteManagerOptions,
  ToolScopeRegistry,
} from '../src/index.js'
import {
  BrowserSessionStore,
  createBrowserScopeFactory,
  createBrowserTools,
  type BrowserDriver,
  type BrowserPage,
} from '../../../plugins/tool-browser/src/index.js'
import { createToolScriptScopeFactory } from '@coworker/plugin-tool-script'
import { createCodeExecScopeFactory } from '../../../plugins/tool-code-exec/src/index.js'
import { createWebSearchScopeFactory } from '../../../plugins/tool-web-search/src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-sprite-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function createMemory(dataDir: string): Promise<MemoryEngine> {
  const memory = new MemoryEngine({
    store: new FileMemoryStore(path.join(dataDir, 'memory')),
    embedder: new NoopEmbedder(),
  })
  await memory.init()
  cleanups.push(async () => memory.close())
  return memory
}

function createBrain(requests: LLMCompleteRequest[]): Brain {
  const brain = new Brain('mock', 'm1')
  brain.registerProvider(
    new MockLLMProvider('mock', 'm1', (req) => {
      requests.push(req)
      return 'Acknowledged.'
    }),
  )
  return brain
}

function createManager(options: {
  dataDir: string
  memory: MemoryEngine
  brain: Brain
  maxActiveSprites?: number
  locale?: 'zh-CN' | 'en'
  startLoops?: boolean
  managerOptions?: Partial<SpriteManagerOptions>
}): SpriteManager {
  const manager = new SpriteManager({
    dataDir: options.dataDir,
    memory: options.memory,
    brain: options.brain,
    workspaceRoot: options.dataDir,
    hostName: 'Main',
    maxActiveSprites: options.maxActiveSprites,
    locale: options.locale ?? 'zh-CN',
    startLoops: options.startLoops ?? true,
    ...options.managerOptions,
  })
  cleanups.push(async () => manager.stopAll())
  return manager
}

function createTestBrowserStore(root: string): BrowserSessionStore {
  let currentUrl = ''
  const page: BrowserPage = {
    get url() {
      return currentUrl
    },
    async goto(url) {
      currentUrl = url
    },
    async title() {
      return 'Example'
    },
    screenshot: async () => Buffer.alloc(0),
    locator: () => ({
      click: async () => {},
      fill: async () => {},
      selectOption: async () => undefined,
      hover: async () => {},
      press: async () => {},
      innerText: async () => '',
      innerHTML: async () => '',
    }),
    evaluate: (async () => undefined) as unknown as BrowserPage['evaluate'],
    innerText: async () => '',
    content: async () => '',
  }
  const driver: BrowserDriver = {
    async launch() {
      return {
        async newContext() {
          return {
            pages: [page],
            async newPage() {
              return page
            },
            async close() {},
          }
        },
        async close() {},
      }
    },
  }
  return new BrowserSessionStore({
    screenshotsDir: path.join(root, 'browser-screenshots'),
    driver,
  })
}

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('sprite runtime host', () => {
  it('creates the complete sprite layout with independent stores and an empty passive runtime', async () => {
    const dataDir = tempDir()
    const memory = await createMemory(dataDir)
    const requests: LLMCompleteRequest[] = []
    const brain = createBrain(requests)
    const manager = createManager({ dataDir, memory, brain })

    const sprite = manager.create({
      name: 'Tide Scout',
      role: 'Tracks tides and reef conditions',
      systemPromptOverlay: 'Be precise and cite measurements.',
      palaces: ['ocean'],
      workspacePath: path.join(dataDir, 'work'),
    })
    const id = sprite.manifest.id
    const spriteDir = spriteDirectory(dataDir, id)

    expect(id).toMatch(/^spr_[a-z0-9_-]+$/)
    expect(sprite.directory).toBe(spriteDir)
    expect(existsSync(path.join(spriteDir, 'manifest.json'))).toBe(true)
    expect(existsSync(path.join(spriteDir, 'identity', 'name.txt'))).toBe(true)
    expect(existsSync(path.join(spriteDir, 'thinking.md'))).toBe(true)
    expect(existsSync(path.join(spriteDir, 'short_term_snapshot.json'))).toBe(true)
    expect(existsSync(path.join(spriteDir, 'tasks.json'))).toBe(true)
    expect(existsSync(path.join(spriteDir, 'alarms.json'))).toBe(true)
    expect(existsSync(path.join(spriteDir, 'logs'))).toBe(true)
    expect(existsSync(path.join(spriteDir, 'logs', 'bubbles', 'state'))).toBe(true)

    const manifest = readJson<Record<string, unknown>>(path.join(spriteDir, 'manifest.json'))
    expect(manifest['version']).toBe(2)
    expect(manifest['name_meaning']).toBe('')
    expect(manifest['prompt_template']).toBe('')
    expect(manifest['bound_participants']).toEqual([])
    expect(manifest['id']).toBe(id)
    expect(manifest['name']).toBe('Tide Scout')
    expect(manifest['role']).toBe('Tracks tides and reef conditions')
    expect(manifest['status']).toBe('active')
    expect(manifest['system_prompt_overlay']).toBe('Be precise and cite measurements.')
    expect(manifest['palaces']).toEqual(['ocean'])
    expect(manifest['workspace_path']).toBe(path.resolve(dataDir, 'work'))
    expect(manifest['allow_tick']).toBe(false)
    expect(manifest['enable_periodic_subconscious']).toBe(false)
    expect(manifest['promoted_from_bubble_id']).toBeNull()
    expect(manifest['archived_at']).toBeNull()

    // Anti-spin defaults: event driven, tick off, no model call on start.
    expect(sprite.runtime.state.passive_mode).toBe(true)
    expect(sprite.runtime.state.tick).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(requests).toHaveLength(0)

    // Bubble snapshots belong to this sprite, not to the host.
    expect(sprite.runtime.bubbles).not.toBeNull()
    expect(sprite.runtime.bubbles!.store.stateDir).toBe(
      path.join(spriteDir, 'logs', 'bubbles', 'state'),
    )

    const second = manager.create({ name: 'Second Mate', role: 'Hands on deck' })
    sprite.runtime.tasks!.create('survey the reef')
    sprite.runtime.alarms!.set(new Date(Date.now() + 60_000), 'check the tide')
    sprite.runtime.shortTerm.append({ role: 'user', content: 'first only', source: 'test' })
    await sprite.runtime.memory.write('sprite private reef notes')

    expect(second.runtime.tasks!.list()).toHaveLength(0)
    expect(second.runtime.alarms!.list()).toHaveLength(0)
    expect(second.runtime.shortTerm.all()).toHaveLength(0)
    expect(second.runtime.bubbles).not.toBe(sprite.runtime.bubbles)
    expect(readJson<{ tasks: unknown[] }>(path.join(second.directory, 'tasks.json')).tasks).toEqual(
      [],
    )

    // Long-term memory: the host's default view never sees the sprite domain.
    expect(await memory.list(MAIN_MEMORY_OWNER)).toHaveLength(0)
    expect((await memory.list(spriteMemoryOwner(id))).map((hit) => hit.content)).toContain(
      'sprite private reef notes',
    )

    const sharedWrite = await sprite.memory.write('shared reef glossary', { shared: true })
    expect((await memory.get(sharedWrite.ids[0]!))?.user_id).toBe(SHARED_MEMORY_OWNER)
    expect(await memory.list(MAIN_MEMORY_OWNER)).toHaveLength(0)
  })

  it('wakes only for a message or one of its own alarms and then idles again', async () => {
    const dataDir = tempDir()
    const memory = await createMemory(dataDir)
    const requests: LLMCompleteRequest[] = []
    const brain = createBrain(requests)
    const manager = createManager({ dataDir, memory, brain })
    const sprite = manager.create({ name: 'Quiet Watcher', role: 'Watches the horizon' })
    const runtime = sprite.runtime

    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(requests).toHaveLength(0)

    runtime.enqueue({
      sender_id: 'human',
      content: 'Report the horizon.',
      conversation_id: null,
      source: 'stream',
    })
    await waitFor(() => requests.length >= 1)
    await waitFor(() => runtime.state.is_sleeping)
    const afterMessage = requests.length
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(requests.length).toBe(afterMessage)

    runtime.alarms!.set(new Date(Date.now() - 5_000), 'alarm: scan again')
    expect(runtime.checkDueAlarms()).toBe(1)
    await waitFor(() => requests.length > afterMessage)
    await waitFor(() => runtime.state.is_sleeping)
    const afterAlarm = requests.length
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(requests.length).toBe(afterAlarm)
  }, 15_000)

  it('archives to disk, releases the runtime, and unarchives the same memory after a restart', async () => {
    const dataDir = tempDir()
    const memory = await createMemory(dataDir)
    const requests: LLMCompleteRequest[] = []
    const brain = createBrain(requests)
    // Task creation now wakes a sleeping sprite to describe the change; this
    // test only checks the archived/restored state, so keep the loop stopped.
    const manager = createManager({ dataDir, memory, brain, startLoops: false })

    const sprite = manager.create({
      name: 'Reef Keeper',
      role: 'Maintains the reef log',
      systemPromptOverlay: 'Keep the log tidy.',
      seedContext: [
        { role: 'user', content: 'seed context line', source: 'bootstrap' } as WireMessage,
      ],
    })
    const id = sprite.manifest.id
    const owner = spriteMemoryOwner(id)
    sprite.runtime.shortTerm.append({
      role: 'user',
      content: 'remember the reef coordinates',
      source: 'test',
    })
    sprite.runtime.tasks!.create('survey the reef')
    sprite.runtime.alarms!.set(new Date(Date.now() + 60_000), 'follow up on reef')
    await sprite.runtime.memory.write('reef coordinates 12.3N 45.6E')

    const archived = await manager.archive(id)
    expect(archived.status).toBe('archived')
    expect(archived.archived_at).not.toBeNull()
    expect(manager.get(id)).toBeNull()
    expect(manager.getRuntime(id)).toBeNull()

    const snapshot = readJson<{ primary: WireMessage[] }>(
      path.join(dataDir, 'sprites', id, 'short_term_snapshot.json'),
    )
    expect(snapshot.primary.map((message) => message.content)).toEqual([
      'seed context line',
      'remember the reef coordinates',
    ])
    expect(
      readJson<{ tasks: unknown[] }>(path.join(dataDir, 'sprites', id, 'tasks.json')).tasks,
    ).toHaveLength(1)
    const savedAlarms = readJson<{
      schema_version: number
      triggers: Array<{ message: string; trigger: { kind: string } }>
    }>(path.join(dataDir, 'sprites', id, 'alarms.json'))
    expect(savedAlarms.schema_version).toBe(2)
    expect(savedAlarms.triggers).toHaveLength(1)
    expect(savedAlarms.triggers[0]?.message).toBe('follow up on reef')
    expect(savedAlarms.triggers[0]?.trigger.kind).toBe('time')
    expect((await memory.list(owner)).map((hit) => hit.content)).toContain(
      'reef coordinates 12.3N 45.6E',
    )

    const restored = manager.unarchive(id)
    expect(restored.manifest.status).toBe('active')
    expect(restored.manifest.archived_at).toBeNull()
    expect(restored.runtime.shortTerm.all().map((message) => message.content)).toEqual([
      'seed context line',
      'remember the reef coordinates',
    ])
    expect(restored.runtime.tasks!.list().map((task) => task.description)).toEqual([
      'survey the reef',
    ])
    expect(restored.runtime.alarms!.list().map((alarm) => alarm.message)).toEqual([
      'follow up on reef',
    ])
    expect((await restored.memory.list()).map((hit) => hit.content)).toContain(
      'reef coordinates 12.3N 45.6E',
    )

    // A process restart restores a non-archived sprite from disk with no model call.
    restored.runtime.shortTerm.append({
      role: 'user',
      content: 'persisted across restart',
      source: 'test',
    })
    await manager.stopAll()
    const beforeRestartCalls = requests.length
    const restarted = createManager({ dataDir, memory, brain })
    const loaded = restarted.loadAll()
    expect(loaded.map((manifest) => manifest.id)).toEqual([id])
    const loadedSprite = restarted.get(id)
    expect(loadedSprite?.manifest).toMatchObject({
      name: 'Reef Keeper',
      role: 'Maintains the reef log',
      system_prompt_overlay: 'Keep the log tidy.',
    })
    expect(loadedSprite?.runtime.shortTerm.all().map((message) => message.content)).toEqual([
      'seed context line',
      'remember the reef coordinates',
      'persisted across restart',
    ])
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(requests.length).toBe(beforeRestartCalls)
  }, 15_000)

  it('enforces maxActiveSprites on create and unarchive', async () => {
    const dataDir = tempDir()
    const memory = await createMemory(dataDir)
    const brain = createBrain([])
    const manager = createManager({
      dataDir,
      memory,
      brain,
      maxActiveSprites: 1,
      startLoops: false,
    })

    const first = manager.create({ name: 'First' })
    expect(() => manager.create({ name: 'Second' })).toThrow(/1/)
    await manager.archive(first.manifest.id)
    const second = manager.create({ name: 'Second' })
    expect(second.manifest.id).not.toBe(first.manifest.id)
    expect(() => manager.unarchive(first.manifest.id)).toThrow(/1/)
  })

  it('hides host-level tools and renders layered Chinese and English prompts without the tick instinct', async () => {
    const dataDir = tempDir()
    const memory = await createMemory(dataDir)
    const brain = createBrain([])
    const manager = createManager({ dataDir, memory, brain, locale: 'zh-CN', startLoops: false })
    const sprite = manager.create({
      name: 'Lantern',
      role: 'Keeps the night watch',
      systemPromptOverlay: 'Speak quietly and record every light.',
      palaces: ['ocean'],
      authorizedParticipants: ['wecom:single:keeper'],
      workspacePath: path.join(dataDir, 'lantern'),
    })

    const names = sprite.runtime.tools.definitions().map((definition) => definition.name)
    expect(names).not.toContain('restart_self')
    // One tool holds every sprite action; a sprite never gets it.
    expect(names).not.toContain('sprite')
    expect(names).toContain('sleep')
    expect(names).toContain('query_memory')
    const blocked = await sprite.runtime.tools.invoke('restart', 'restart_self', {})
    expect(blocked.is_error).toBe(true)
    expect(blocked.content).toContain('restart_self')

    const prompt = sprite.runtime.systemPromptBuilder!.build()
    expect(prompt).toContain('[PARTNERSHIP]')
    expect(prompt).toContain('Lantern')
    expect(prompt).toContain('Keeps the night watch')
    expect(prompt).toContain('Speak quietly and record every light.')
    expect(prompt).toContain('Main')
    expect(prompt).toContain('[AUTHORIZATION]')
    expect(prompt).toContain('wecom:single:keeper')
    expect(prompt).toContain('ocean')
    expect(prompt).toContain('sleep')
    expect(prompt).toContain('[LANGUAGE_POLICY]')
    expect(prompt).not.toContain('<heartbeat>')
    expect(prompt).not.toContain('[INSTINCTS]')
    expect(prompt).not.toContain('生存本能')

    const identity = new Identity(spriteIdentityDir(dataDir, sprite.manifest.id))
    identity.load()
    const english = new SpriteSystemPromptBuilder({
      manifest: sprite.manifest,
      hostName: 'Main',
      identity,
      identityDirectory: spriteIdentityDir(dataDir, sprite.manifest.id),
      thinkingPath: spriteThinkingPath(dataDir, sprite.manifest.id),
      workspacePath: sprite.manifest.workspace_path,
      locale: 'en',
    }).build()
    expect(english).toContain('I am **Lantern**')
    expect(english).toContain('My responsibility: Keeps the night watch.')
    expect(english).toContain('Speak quietly and record every light.')
    expect(english).toContain('`sleep`')
    expect(english).toContain('shared namespace')
    expect(english).not.toContain('<heartbeat>')
    expect(english).not.toContain('[INSTINCTS]')
  })

  it('installs every non-forbidden runtime tool with sprite-scoped dependencies', async () => {
    const dataDir = tempDir()
    const memory = await createMemory(dataDir)
    const brain = createBrain([])
    const browserSessions = createTestBrowserStore(dataDir)
    cleanups.push(() => browserSessions.stop())
    const persons = new PersonStore(path.join(dataDir, 'persons.json'))
    // Web, code, and browser tools arrive through the sprite's tool scope.
    const toolScopes = new ToolScopeRegistry()
    toolScopes.registerFactory(createCodeExecScopeFactory())
    toolScopes.registerFactory(createToolScriptScopeFactory())
    toolScopes.registerFactory(createWebSearchScopeFactory())
    toolScopes.registerFactory(createBrowserScopeFactory(browserSessions).factory)
    const manager = createManager({
      dataDir,
      memory,
      brain,
      startLoops: false,
      managerOptions: {
        persons,
        toolScopes,
        messaging: {
          mainInbox: new InboxWatcher(),
          external: { send: async () => 'sent', supportsMessageExtra: () => false },
        },
      },
    })
    const sprite = manager.create({
      name: 'Full Kit',
      role: 'Uses every available tool',
      workspacePath: path.join(dataDir, 'full-kit'),
    })

    const withVision = sprite.runtime.tools
      .definitions({ modelHasVision: true })
      .map((definition) => definition.name)
    const withoutVision = sprite.runtime.tools
      .definitions({ modelHasVision: false })
      .map((definition) => definition.name)
    expect([...new Set([...withVision, ...withoutVision])].sort()).toEqual(
      [
        'communicate',
        'list_connections',
        'sleep',
        'breathe',
        'switch_model',
        'get_context',
        'clear_short_term_memory',
        'manage_pinned_context',
        'get_skill',
        'persona',
        'query_memory',
        'manage_memory',
        'set_alarm',
        'list_alarms',
        'cancel_alarm',
        'task_create',
        'task_get',
        'task_list',
        'task_update',
        'read_file',
        'write_file',
        'list_directory',
        'find_files',
        'grep_files',
        'execute_code',
        'get_code_result',
        'kill_code_job',
        'tool_script',
        'search_web',
        'fetch_url',
        'view_image',
        'visual_analyze',
        'browser_open',
        'browser_screenshot',
        'browser_action',
        'browser_get_content',
        'browser_close',
        'browser_view',
        'browser_list_sessions',
        'bubble_spawn',
        'bubble_check',
        'bubble_cancel',
        'bubble_control',
        'bubble_inspect',
        'bubble_wait',
        'bubble_wait_input',
        'bubble_done',
      ].sort(),
    )
    expect(withVision).toContain('view_image')
    expect(withVision).toContain('browser_view')
    expect(withVision).not.toContain('visual_analyze')
    expect(withoutVision).toContain('visual_analyze')
    expect(withoutVision).not.toContain('view_image')
    for (const forbidden of [
      'restart_self',
      'sprite',
      'sprite_delete',
      'sprite_spawn',
      'sprite_sleep',
      'sprite_wake',
    ]) {
      expect(withVision).not.toContain(forbidden)
      expect(withoutVision).not.toContain(forbidden)
    }
  })

  it('isolates sprite browser sessions from main and siblings and closes them on archive', async () => {
    const dataDir = tempDir()
    const memory = await createMemory(dataDir)
    const brain = createBrain([])
    const browserSessions = createTestBrowserStore(dataDir)
    cleanups.push(() => browserSessions.stop())
    const manager = createManager({
      dataDir,
      memory,
      brain,
      startLoops: false,
      managerOptions: {
        toolScopes: (() => {
          const toolScopes = new ToolScopeRegistry()
          toolScopes.registerFactory(createBrowserScopeFactory(browserSessions).factory)
          return toolScopes
        })(),
      },
    })
    const first = manager.create({ name: 'First Browser' })
    const second = manager.create({ name: 'Second Browser' })
    const mainTools = new ToolRegistry()
    mainTools.registerMany(createBrowserTools(browserSessions))
    const sessionId = (content: string): string => {
      const match = /session_id=([0-9a-f]+)/.exec(content)
      if (!match?.[1]) throw new Error(`No browser session id in: ${content}`)
      return match[1]
    }

    const mainId = sessionId(
      (await mainTools.invoke('m1', 'browser_open', { url: 'https://main.example' })).content,
    )
    const firstId = sessionId(
      (
        await first.runtime.tools.invoke('f1', 'browser_open', {
          url: 'https://first.example',
        })
      ).content,
    )
    // A Bubble's explicit owner still wins over its parent Sprite's default,
    // so the Bubble's own cleanup only reclaims the page it opened.
    const bubbleOwner = 'bbl_sprite_tool_scope'
    const bubbleId = sessionId(
      (
        await first.runtime.tools.invoke(
          'f-bubble',
          'browser_open',
          { url: 'https://bubble.example' },
          { owner: bubbleOwner },
        )
      ).content,
    )
    expect(browserSessions.get(bubbleId)?.owner).toBe(bubbleOwner)
    await browserSessions.closeByOwner(bubbleOwner)
    const secondId = sessionId(
      (
        await second.runtime.tools.invoke('s1', 'browser_open', {
          url: 'https://second.example',
        })
      ).content,
    )

    expect(browserSessions.all().map((session) => session.owner)).toEqual([
      'main',
      `sprite:${first.manifest.id}`,
      `sprite:${second.manifest.id}`,
    ])
    const mainList = await mainTools.invoke('m2', 'browser_list_sessions', {})
    const firstList = await first.runtime.tools.invoke('f2', 'browser_list_sessions', {})
    const secondList = await second.runtime.tools.invoke('s2', 'browser_list_sessions', {})
    expect(mainList.content).toContain(mainId)
    expect(mainList.content).not.toContain(firstId)
    expect(firstList.content).toContain(firstId)
    expect(firstList.content).not.toContain(mainId)
    expect(firstList.content).not.toContain(secondId)
    expect(secondList.content).toContain(secondId)
    expect(secondList.content).not.toContain(firstId)

    const crossClose = await first.runtime.tools.invoke('f3', 'browser_close', {
      session_id: secondId,
    })
    expect(crossClose.is_error).toBe(true)
    expect(browserSessions.get(secondId)?.owner).toBe(`sprite:${second.manifest.id}`)

    await manager.archive(first.manifest.id)
    expect(browserSessions.all().map((session) => session.owner)).toEqual([
      'main',
      `sprite:${second.manifest.id}`,
    ])
  })

  it('lets main-line memory tools target sprite and shared namespaces while keeping the default', async () => {
    const dataDir = tempDir()
    const memory = await createMemory(dataDir)
    const brain = createBrain([])
    const manager = createManager({ dataDir, memory, brain, startLoops: false })
    const sprite = manager.create({ name: 'Archivist', role: 'Keeps shared records' })
    const owner = spriteMemoryOwner(sprite.manifest.id)
    await sprite.runtime.memory.write('sprite archive secret')
    await sprite.memory.write('shared archive glossary', { shared: true })
    await memory.write('main archive note', { userId: MAIN_MEMORY_OWNER })

    const tools = createMemoryTools(memory, { snapshotDir: path.join(dataDir, 'snapshots') })
    const query = tools.find((tool) => tool.definition.name === 'query_memory')!
    // The file backend has no search engine: the tool names the readable
    // directories and leaves reading them to the model.
    const memoryRoot = path.resolve(dataDir, 'memory')
    const defaultResult = await query.execute({ query: 'archive' }, {})
    const defaultText = typeof defaultResult === 'string' ? defaultResult : defaultResult.content
    expect(defaultText).toContain(path.join(memoryRoot, 'main'))
    expect(defaultText).toContain(path.join(memoryRoot, 'shared'))
    expect(defaultText).not.toContain('sprite private')
    expect(defaultText).not.toContain(path.join(memoryRoot, `sprite_${sprite.manifest.id}`))

    const ownerResult = await query.execute({ query: 'archive', owner }, {})
    const ownerText = typeof ownerResult === 'string' ? ownerResult : ownerResult.content
    expect(ownerText).toContain(path.join(memoryRoot, `sprite_${sprite.manifest.id}`))
    expect(ownerText).not.toContain(path.join(memoryRoot, 'main'))

    const sharedResult = await query.execute({ query: 'archive', scope: 'shared' }, {})
    const sharedText = typeof sharedResult === 'string' ? sharedResult : sharedResult.content
    expect(sharedText).toContain(path.join(memoryRoot, 'shared'))
    expect(sharedText).not.toContain(path.join(memoryRoot, 'main'))

    const manage = tools.find((tool) => tool.definition.name === 'manage_memory')!
    await manage.execute(
      { action: 'write', content: 'shared tool write fact', scope: 'shared' },
      {},
    )
    expect((await memory.list(SHARED_MEMORY_OWNER)).map((hit) => hit.content)).toContain(
      'shared tool write fact',
    )

    // A sprite's own memory tool can also publish into the shared namespace.
    const spriteTools = createMemoryTools(sprite.memory, {
      snapshotDir: path.join(dataDir, 'snapshots-sprite'),
    })
    const spriteManage = spriteTools.find((tool) => tool.definition.name === 'manage_memory')!
    await spriteManage.execute(
      { action: 'write', content: 'sprite shared through scoped tool', scope: 'shared' },
      {},
    )
    expect((await memory.list(SHARED_MEMORY_OWNER)).map((hit) => hit.content)).toContain(
      'sprite shared through scoped tool',
    )
    expect((await memory.list(owner)).map((hit) => hit.content)).not.toContain(
      'sprite shared through scoped tool',
    )

    // A sprite's query_memory guidance never names the main line's directory.
    const spriteQuery = spriteTools.find((tool) => tool.definition.name === 'query_memory')!
    const spriteResult = await spriteQuery.execute({ query: 'archive' }, {})
    const spriteText = typeof spriteResult === 'string' ? spriteResult : spriteResult.content
    expect(spriteText).toContain(path.join(memoryRoot, `sprite_${sprite.manifest.id}`))
    expect(spriteText).toContain(path.join(memoryRoot, 'shared'))
    expect(spriteText).not.toContain(path.join(memoryRoot, 'main'))

    const missingSpriteScope = await query.execute({ query: 'archive', scope: 'sprite' }, {})
    expect(
      typeof missingSpriteScope === 'string' ? missingSpriteScope : missingSpriteScope.content,
    ).toContain('sprite:<id>')
  })

  it('rolls back the opened sprite tool scope if sprite assembly fails mid-load', async () => {
    const dataDir = tempDir()
    const memory = await createMemory(dataDir)
    const brain = createBrain([])
    const toolScopes = new ToolScopeRegistry()
    const disposedScopes: string[] = []
    toolScopes.registerFactory((scope) => ({
      tools: [],
      dispose: () => {
        disposedScopes.push(`${scope.kind}:${scope.scopeId}`)
      },
    }))

    let failOnce = true
    const manager = createManager({
      dataDir,
      memory,
      brain,
      startLoops: false,
      managerOptions: {
        toolScopes,
        toolFactory: () => {
          if (failOnce) {
            failOnce = false
            throw new Error('injected toolFactory failure')
          }
          return []
        },
      },
    })

    expect(() => manager.create({ name: 'Flaky Sprite' })).toThrow(/injected toolFactory failure/)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(disposedScopes).toHaveLength(1)

    // Because the failed load released its tool scope, loading the persisted sprite succeeds cleanly.
    const restored = manager.loadAll()
    expect(restored).toHaveLength(1)
    expect(restored[0]?.name).toBe('Flaky Sprite')
  })
})
