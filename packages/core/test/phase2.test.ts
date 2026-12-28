import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileMemoryStore, MemoryEngine, NoopEmbedder, InMemoryMemoryStore } from '@coworker/memory'
import {
  AgentRuntime,
  Brain,
  ContextBudgetMonitor,
  createVisionTools,
  Identity,
  InboxWatcher,
  MockLLMProvider,
  ShortTermMemory,
  SystemPromptBuilder,
  ToolRegistry,
  type LLMCompleteRequest,
} from '../src/index.js'
import { BrowserSessionStore, createBrowserTools } from '../../../plugins/tool-browser/src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.()
  }
})

function makeTempDir(prefix: string): string {
  const dir = path.join(
    os.tmpdir(),
    `coworker-phase2-${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  )
  mkdirSync(dir, { recursive: true })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const TINY_PNG = Buffer.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0,
  0, 31, 21, 196, 137, 0, 0, 0, 10, 73, 68, 65, 84, 120, 156, 99, 0, 1, 0, 0, 5, 0, 1, 13, 10, 45,
  180, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
])

describe('Phase 2: ContextBudgetMonitor, Vision Tools, and MemoryEngine.update', () => {
  it('measures model pins + thinking.md, pushes wake=false budget notice, and cancels stale notice on compressGeneration bump', async () => {
    const tmp = makeTempDir('budget')
    const thinkingPath = path.join(tmp, 'thinking.md')
    // One unbroken 600-character run is 100 tokens under estimateTextTokens (6 per token).
    writeFileSync(thinkingPath, 'X'.repeat(600), 'utf8') // 100 tokens

    const stm = new ShortTermMemory(undefined, { maxTokens: 500, treeEnabled: true })
    stm.pin('sys_tasks', 'Task board', 'S'.repeat(2000), { systemManaged: true })
    stm.pin('model_notes', 'Model notes', 'M'.repeat(600), { systemManaged: false }) // 100 tokens

    const identity = new Identity(path.join(tmp, 'identity'))
    const promptBuilder = new SystemPromptBuilder({ identity, thinkingPath })
    const inbox = new InboxWatcher()

    const monitor = new ContextBudgetMonitor(stm, promptBuilder, inbox, { threshold: 0.19 })
    monitor.onCycle()

    expect(monitor.snapshot?.model_pin_tokens).toBe(100)
    expect(monitor.snapshot?.thinking_tokens).toBe(100)
    expect(monitor.snapshot?.model_authored_tokens).toBe(200)
    expect(monitor.snapshot?.over_budget).toBe(true)
    expect(stm.contextBudget?.over_budget).toBe(true)
    expect(inbox.size).toBe(1)

    // Reduce model pin below threshold, compress to advance compressGeneration, verify stale event cancelled
    stm.unpin('model_notes')
    writeFileSync(thinkingPath, 'small', 'utf8')
    stm.append({ role: 'user', content: 'hi' })
    stm.append({ role: 'assistant', content: 'ok' })
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'summary text'))
    await stm.compressMessages(brain, { keepTailCount: 0, trigger: 'tool' })

    monitor.onCycle()
    expect(monitor.snapshot?.over_budget).toBe(false)
    expect(inbox.size).toBe(0)
  })

  it('supports view_image multimodal content_blocks in AgentRuntime and visual_analyze in blocking & async modes', async () => {
    const tmp = makeTempDir('vision')
    const imgPath = path.join(tmp, 'shot.png')
    const badPath = path.join(tmp, 'notes.txt')
    writeFileSync(imgPath, TINY_PNG)
    writeFileSync(badPath, 'not an image', 'utf8')

    const store = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()
    cleanups.push(() => memory.close())

    let turn = 0
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req: LLMCompleteRequest) => {
        // Vision sub-call receives base64 image block
        if (
          req.messages.some(
            (m) => Array.isArray(m.content) && m.content.some((b) => b['type'] === 'image'),
          )
        ) {
          return 'red pixel detected'
        }
        turn += 1
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'v1', name: 'view_image', arguments: { image_path: 'shot.png' } }],
            stopReason: 'tool_use',
            model: 'm1',
            provider: 'mock',
            usage: { input_tokens: 10, output_tokens: 10 },
            reasoningContent: null,
          }
        }
        return 'saw the image'
      }),
    )

    const tools = new ToolRegistry()
    const runtime = new AgentRuntime({
      brain,
      memory,
      tools,
      autoRecallEnabled: false,
      enforceToolRequired: false,
    })
    cleanups.push(() => runtime.close())

    for (const t of createVisionTools({
      brain,
      inbox: runtime.inboxWatcher,
      workspaceRoot: tmp,
      allowBlock: false,
    })) {
      tools.register(t)
    }

    runtime.enqueue({
      sender_id: 'u1',
      content: 'inspect shot.png',
      conversation_id: null,
      source: 'rest',
    })
    await runtime.stepOnce()

    // Short-term stores structured image + text blocks for view_image tool result
    const toolMsg = runtime.shortTerm
      .all()
      .find((m) => m.role === 'tool' && m.tool_call_id === 'v1')
    expect(Array.isArray(toolMsg?.content)).toBe(true)
    if (Array.isArray(toolMsg?.content)) {
      expect(toolMsg.content.some((b) => b['type'] === 'image')).toBe(true)
    }

    // Unsupported image file fails cleanly
    const badRes = await tools.invoke('bad', 'view_image', { image_path: 'notes.txt' })
    expect(badRes.is_error).toBe(true)

    // Unconfigured vision fails cleanly
    const unconfRes = await tools.invoke('va0', 'visual_analyze', {
      media_path: 'shot.png',
      question: 'what color?',
    })
    expect(unconfRes.is_error).toBe(true)

    // Configure vision and test async main-loop mode
    brain.updateModelConfig({ vision: { provider: 'mock', model: 'm1' } })
    const asyncRes = await tools.invoke('va1', 'visual_analyze', {
      media_path: 'shot.png',
      question: 'what color?',
    })
    expect(asyncRes.is_error).toBe(false)
    await new Promise((r) => setTimeout(r, 30))
    const inboxItems = runtime.inboxWatcher.getPending()
    expect(inboxItems.some((e) => e.content.includes('red pixel detected'))).toBe(true)

    // Blocking bubble mode returns analysis directly
    const blockingRegistry = new ToolRegistry()
    for (const t of createVisionTools({ brain, workspaceRoot: tmp, allowBlock: true })) {
      blockingRegistry.register(t)
    }
    const blockRes = await blockingRegistry.invoke('va2', 'visual_analyze', {
      media_path: imgPath,
      question: 'what color?',
    })
    expect(blockRes.is_error).toBe(false)
    expect(blockRes.content).toContain('red pixel detected')
  })

  it('updates content and tags via MemoryEngine.update on both InMemoryMemoryStore and FileMemoryStore', async () => {
    const tmp = makeTempDir('mem-update')
    const sqliteEngine = new MemoryEngine({
      store: new InMemoryMemoryStore(),
      embedder: new NoopEmbedder(),
    })
    await sqliteEngine.init()
    cleanups.push(() => sqliteEngine.close())

    const w1 = await sqliteEngine.write('initial sqlite fact', {
      category: 'fact',
      tags: ['alpha'],
    })
    const id1 = w1.ids[0]!
    const u1 = await sqliteEngine.update(id1, 'updated sqlite fact', { tags: ['beta', 'beta'] })
    expect(u1?.content).toBe('updated sqlite fact')
    expect(u1?.tags).toEqual(['beta'])
    const fetched1 = await sqliteEngine.get(id1)
    expect(fetched1?.content).toBe('updated sqlite fact')
    expect(fetched1?.tags).toEqual(['beta'])
    expect(await sqliteEngine.update('missing-id', 'noop')).toBeNull()

    const fileEngine = new MemoryEngine({
      store: new FileMemoryStore(path.join(tmp, 'long_term')),
      embedder: new NoopEmbedder(),
    })
    await fileEngine.init()
    cleanups.push(() => fileEngine.close())
    const w2 = await fileEngine.write('initial file fact', { category: 'fact', tags: ['t1'] })
    const id2 = w2.ids[0]!
    const u2 = await fileEngine.update(id2, 'updated file fact', { tags: ['t2'] })
    expect(u2?.content).toBe('updated file fact')
    // The file backend writes Obsidian Markdown, one owner directory per namespace.
    const markdownFiles = readdirSync(path.join(tmp, 'long_term', 'main'))
    expect(markdownFiles).toHaveLength(1)
    expect(markdownFiles[0]).toMatch(/\.md$/)
    const markdown = readFileSync(path.join(tmp, 'long_term', 'main', markdownFiles[0]!), 'utf8')
    expect(markdown).toContain('updated file fact')
    expect(markdown).toContain('tags: ["t2"]')
    const listed = await fileEngine.list('agent', 10)
    expect(listed.some((m) => m.id === id2 && m.tags.includes('t2'))).toBe(true)
  })

  it('dynamically gates view_image/browser_view vs visual_analyze by currentModelHasVision and enforces queryWithVision capability checks', async () => {
    const tmp = makeTempDir('vision-gate')
    const seenToolsPerTurn: string[][] = []
    const brain = new Brain('vision-p', 'vis-1')
    brain.registerProvider(
      new MockLLMProvider(
        'vision-p',
        'vis-1',
        (req) => {
          seenToolsPerTurn.push((req.tools ?? []).map((t) => t.name))
          return 'ok'
        },
        {
          supportsVision: (m) => m.startsWith('vis'),
          supportsVideo: (m) => m === 'vid-1',
          models: ['vis-1', 'txt-1', 'vid-1'],
        },
      ),
    )

    const tools = new ToolRegistry()
    const memory = new MemoryEngine({
      store: new InMemoryMemoryStore(),
      embedder: new NoopEmbedder(),
    })
    await memory.init()
    cleanups.push(() => memory.close())

    const runtime = new AgentRuntime({
      brain,
      memory,
      tools,
      autoRecallEnabled: false,
      enforceToolRequired: false,
    })
    cleanups.push(() => runtime.close())

    const browserStore = new BrowserSessionStore({ screenshotsDir: path.join(tmp, 'shots') })
    for (const t of [
      ...createVisionTools({ brain, inbox: runtime.inboxWatcher, workspaceRoot: tmp }),
      ...createBrowserTools(browserStore),
    ]) {
      tools.register(t)
    }

    // 1) Vision model active: view_image + browser_view exposed, visual_analyze hidden
    expect(brain.currentModelHasVision).toBe(true)
    const visNames = tools.definitions({ modelHasVision: true }).map((d) => d.name)
    expect(visNames).toContain('view_image')
    expect(visNames).toContain('browser_view')
    expect(visNames).not.toContain('visual_analyze')

    runtime.enqueue({ sender_id: 'u1', content: 'turn 1', conversation_id: null, source: 'rest' })
    await runtime.stepOnce()
    expect(seenToolsPerTurn[0]).toContain('view_image')
    expect(seenToolsPerTurn[0]).toContain('browser_view')
    expect(seenToolsPerTurn[0]).not.toContain('visual_analyze')

    // 2) Switch to non-vision model: visual_analyze exposed, view_image + browser_view hidden
    brain.switchModel('vision-p', 'txt-1')
    expect(brain.currentModelHasVision).toBe(false)
    runtime.enqueue({ sender_id: 'u1', content: 'turn 2', conversation_id: null, source: 'rest' })
    await runtime.stepOnce()
    expect(seenToolsPerTurn[1]).toContain('visual_analyze')
    expect(seenToolsPerTurn[1]).not.toContain('view_image')
    expect(seenToolsPerTurn[1]).not.toContain('browser_view')

    // 3) Admin capability declaration flips txt-1 -> vision=true dynamically
    brain.getProvider('vision-p')!.declareModelCapabilities?.('txt-1', { vision: true })
    expect(brain.currentModelHasVision).toBe(true)

    // 4) queryWithVision rejects non-vision or non-video models cleanly
    brain.getProvider('vision-p')!.declareModelCapabilities?.('txt-1', { vision: false })
    await expect(
      brain.queryWithVision([{ role: 'user', content: 'hi' }], {
        visionProvider: 'vision-p',
        visionModel: 'txt-1',
      }),
    ).rejects.toThrow(/txt-1/)
    await expect(
      brain.queryWithVision([{ role: 'user', content: 'hi' }], {
        visionProvider: 'vision-p',
        visionModel: 'vis-1',
        requireVideo: true,
      }),
    ).rejects.toThrow(/vis-1/)
  })
})
