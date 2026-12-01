import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { withLocale } from '@coworker/i18n'
import { FileMemoryStore, MemoryEngine, NoopEmbedder } from '@coworker/memory'
import {
  Brain,
  BubbleStore,
  createSpriteTools,
  createSystemTools,
  InboxWatcher,
  MockLLMProvider,
  readSpriteWebChatParticipants,
  rememberSpriteWebChatParticipant,
  SpriteManager,
  spriteParticipantId,
  spriteWebChatParticipantsPath,
  tr,
  type LLMCompleteRequest,
  type SpriteHandle,
} from '../src/index.js'
import type { CommunicateDispatchRequest } from '../src/tools/communicateTools.js'
import type { Tool } from '../src/tools/registry.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-sprite-webchat-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeBrain(requests: LLMCompleteRequest[] = []): Brain {
  const brain = new Brain('mock', 'm1', { retryBackoffMs: 0, messageTimePrefix: false })
  brain.registerProvider(
    new MockLLMProvider(
      'mock',
      'm1',
      (request) => {
        requests.push(request)
        return 'Acknowledged.'
      },
      { models: ['m1', 'm2'] },
    ),
  )
  brain.registerProvider(
    new MockLLMProvider('alt', 'a1', () => 'Acknowledged.', { models: ['a1'] }),
  )
  return brain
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

interface Harness {
  dataDir: string
  brain: Brain
  memory: MemoryEngine
  manager: SpriteManager
  externalCalls: CommunicateDispatchRequest[]
  traffic: Array<Record<string, unknown>>
}

async function harness(
  options: {
    dataDir?: string
    brain?: Brain
    memory?: MemoryEngine
    locale?: 'zh-CN' | 'en'
    hostName?: string
  } = {},
): Promise<Harness> {
  const dataDir = options.dataDir ?? tempDir()
  const brain = options.brain ?? makeBrain()
  const memory = options.memory ?? (await createMemory(dataDir))
  const externalCalls: CommunicateDispatchRequest[] = []
  const traffic: Array<Record<string, unknown>> = []
  const manager = new SpriteManager({
    dataDir,
    brain,
    memory,
    workspaceRoot: dataDir,
    hostName: options.hostName ?? 'Aster',
    locale: options.locale ?? 'zh-CN',
    maxActiveSprites: 10,
    startLoops: false,
    messaging: {
      mainInbox: new InboxWatcher(),
      external: {
        send: async (request) => {
          externalCalls.push(request)
          return 'sent'
        },
        supportsMessageExtra: () => true,
      },
      recordTraffic: (entry) => traffic.push({ ...entry }),
    },
  })
  cleanups.push(async () => manager.stopAll())
  return { dataDir, brain, memory, manager, externalCalls, traffic }
}

async function sendAsSprite(sprite: SpriteHandle, args: Record<string, unknown>): Promise<string> {
  const tool = sprite.runtime.tools.get('communicate')
  if (!tool) throw new Error('sprite communicate tool is not registered')
  const result = await tool.execute(args, {})
  return typeof result === 'string' ? result : result.content
}

function runTool(tool: Tool | undefined, args: Record<string, unknown> = {}): Promise<string> {
  if (!tool) throw new Error('tool is not registered')
  return Promise.resolve(tool.execute(args, {})).then((result) =>
    typeof result === 'string' ? result : result.content,
  )
}

describe('direct Web Chat delivery and replies', () => {
  it('delivers, remembers the participant, and records inbound traffic', async () => {
    const h = await harness()
    const sprite = h.manager.create({ name: 'Atlas', role: 'Keeps records' })
    const id = sprite.manifest.id

    const result = h.manager.deliverWebChatMessage(id, {
      senderId: 'w:alice',
      content: 'hello atlas',
      conversationId: null,
    })
    expect(result.conversationId).toBe(spriteParticipantId(id))
    expect(readSpriteWebChatParticipants(h.dataDir, id)).toEqual(['w:alice'])
    expect(existsSync(spriteWebChatParticipantsPath(h.dataDir, id))).toBe(true)

    const pending = sprite.runtime.inboxWatcher.getPending()
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({
      participant_id: 'w:alice',
      content: 'hello atlas',
      conversation_id: spriteParticipantId(id),
      source: 'web_chat',
    })
    expect(h.traffic).toContainEqual(
      expect.objectContaining({
        direction: 'inbound',
        channel: 'stream',
        source: 'web_chat',
        actor: spriteParticipantId(id),
        actor_name: 'Atlas',
      }),
    )
  })

  it('refuses missing, archived, unloaded sprites and internal senders', async () => {
    const h = await harness()
    const sprite = h.manager.create({ name: 'Atlas' })
    const id = sprite.manifest.id
    expect(() =>
      h.manager.deliverWebChatMessage('spr_missing', { senderId: 'w:alice', content: 'x' }),
    ).toThrow(tr('sprite.not_found', { id: 'spr_missing' }))
    for (const senderId of ['', 'main', 'sprite:spr_peer', 'bubble:bbl_1', 'openai:control']) {
      expect(() => h.manager.deliverWebChatMessage(id, { senderId, content: 'x' })).toThrow(
        /invalid|无效/i,
      )
    }
    await h.manager.archive(id)
    expect(() =>
      h.manager.deliverWebChatMessage(id, { senderId: 'w:alice', content: 'x' }),
    ).toThrow(/archived|归档/i)
  })

  it('lets a remembered Web Chat participant be answered without the IM allow-list', async () => {
    const h = await harness()
    const sprite = h.manager.create({ name: 'Atlas', authorizedParticipants: [] })
    const id = sprite.manifest.id
    h.manager.deliverWebChatMessage(id, { senderId: 'w:alice', content: 'hello' })
    sprite.runtime.inboxWatcher.getPending()

    await sendAsSprite(sprite, { participant_id: 'w:alice', message: 'hi there' })
    expect(h.externalCalls).toHaveLength(1)
    expect(h.externalCalls[0]).toMatchObject({
      participant_id: 'w:alice',
      conversation_id: spriteParticipantId(id),
      message: 'hi there',
      extra: undefined,
      actor: spriteParticipantId(id),
      actor_name: 'Atlas',
    })

    // An explicit direct conversation id behaves the same even without a remembered mode.
    await sendAsSprite(sprite, {
      participant_id: 'w:alice',
      conversation_id: spriteParticipantId(id),
      message: 'again',
    })
    expect(h.externalCalls[1]).toMatchObject({
      conversation_id: spriteParticipantId(id),
      message: 'again',
      extra: undefined,
    })

    // Unauthorized external IM and host control addresses remain closed.
    await expect(
      sendAsSprite(sprite, { participant_id: 'wecom:group:reef', message: 'outside' }),
    ).rejects.toThrow(/not authorized|未被授权/i)
    await expect(
      sendAsSprite(sprite, { participant_id: 'openai:control', message: 'control' }),
    ).rejects.toThrow(/control|控制/i)
  })

  it('separates a handover from a direct thread when the model omits conversation_id', async () => {
    const h = await harness()
    const sprite = h.manager.create({ name: 'Atlas' })
    const id = sprite.manifest.id
    h.externalCalls.length = 0

    // A direct turn is the latest inbound: an omitted conversation_id means the direct thread.
    h.manager.deliverWebChatMessage(id, { senderId: 'w:bob', content: 'direct hello' })
    expect(h.manager.webChatReplyFor(id, 'w:bob', null).directConversationId).toBe(
      spriteParticipantId(id),
    )

    // A handover turn makes the same omitted conversation ambiguous: keep the
    // participant's handover conversation and the signature.
    await h.manager.transferParticipant(id, {
      participant_id: 'w:bob',
      conversation_id: 'handover-1',
    })
    h.externalCalls.length = 0
    h.manager.routeInbound({ participant_id: 'w:bob', conversation_id: 'handover-1' })
    expect(h.manager.webChatReplyFor(id, 'w:bob', null).directConversationId).toBeNull()
    await sendAsSprite(sprite, { participant_id: 'w:bob', message: 'handover answer' })
    expect(h.externalCalls[0]!.conversation_id).toBeNull()
    expect(h.externalCalls[0]!.message).toContain(
      withLocale('zh-CN', () => tr('sprite.messaging.signature', { name: 'Atlas' })),
    )

    // An explicit direct conversation still answers in the dedicated thread.
    await sendAsSprite(sprite, {
      participant_id: 'w:bob',
      conversation_id: spriteParticipantId(id),
      message: 'direct answer',
    })
    expect(h.externalCalls[1]!.conversation_id).toBe(spriteParticipantId(id))
    expect(h.externalCalls[1]!.message).toBe('direct answer')

    // A later direct inbound makes the omitted form direct again.
    h.manager.deliverWebChatMessage(id, { senderId: 'w:bob', content: 'direct again' })
    await sendAsSprite(sprite, { participant_id: 'w:bob', message: 'direct thread' })
    expect(h.externalCalls[2]!.conversation_id).toBe(spriteParticipantId(id))
  })

  it('keeps the reply path after a restart and bounds the participant list', async () => {
    const h = await harness()
    const sprite = h.manager.create({ name: 'Atlas' })
    const id = sprite.manifest.id
    h.manager.deliverWebChatMessage(id, { senderId: 'w:alice', content: 'before restart' })
    await h.manager.stopAll()

    const restarted = await harness({ dataDir: h.dataDir, brain: h.brain, memory: h.memory })
    restarted.manager.loadAll()
    const revived = restarted.manager.get(id)!
    await sendAsSprite(revived, { participant_id: 'w:alice', message: 'after restart' })
    expect(restarted.externalCalls[0]).toMatchObject({
      participant_id: 'w:alice',
      conversation_id: spriteParticipantId(id),
      message: 'after restart',
    })

    for (let index = 0; index < 5; index += 1) {
      rememberSpriteWebChatParticipant(h.dataDir, id, `w:${index}`, 3)
    }
    expect(readSpriteWebChatParticipants(h.dataDir, id).slice(-3)).toEqual(['w:2', 'w:3', 'w:4'])
  })

  it('tells the sprite in its own language that Web Chat needs no IM allow-list', async () => {
    const h = await harness({ locale: 'zh-CN' })
    const sprite = h.manager.create({ name: 'Atlas' })
    const zhPrompt = h.manager.previewPrompt(sprite.manifest.id)?.content ?? ''
    expect(zhPrompt).toContain(withLocale('zh-CN', () => tr('sprite.prompt.web_direct')))
    expect(zhPrompt).toContain('web_chat')

    const english = await harness({
      dataDir: h.dataDir,
      brain: h.brain,
      memory: h.memory,
      locale: 'en',
    })
    const enPrompt = english.manager.previewPrompt(sprite.manifest.id)?.content ?? ''
    expect(enPrompt).toContain(withLocale('en', () => tr('sprite.prompt.web_direct')))
    expect(enPrompt).toContain('web_chat')
  })
})

describe('sprite model switching', () => {
  it('overrides a loaded sprite model, updates brain and runtime state, and persists it', async () => {
    const h = await harness()
    const sprite = h.manager.create({ name: 'Atlas' })
    const id = sprite.manifest.id
    expect(sprite.runtime.brain.currentProvider).toBe('mock')

    const updated = h.manager.updateModel(id, { provider: 'alt', model: 'a1' })
    expect(updated).toMatchObject({
      provider: 'alt',
      model: 'a1',
      activeChanged: true,
    })
    expect(sprite.runtime.brain.currentProvider).toBe('alt')
    expect(sprite.runtime.brain.currentModel).toBe('a1')
    expect(sprite.runtime.state.current_provider).toBe('alt')
    expect(sprite.runtime.state.current_model).toBe('a1')
    expect(
      JSON.parse(readFileSync(path.join(h.dataDir, 'sprites', id, 'manifest.json'), 'utf8')),
    ).toMatchObject({ provider: 'alt', model: 'a1' })
  })

  it('inherits the main line again with an empty provider', async () => {
    const h = await harness()
    const sprite = h.manager.create({ name: 'Atlas', provider: 'alt', model: 'a1' })
    const id = sprite.manifest.id
    // An empty provider alone is the reset: the model must not carry over.
    h.manager.updateModel(id, { provider: '' })
    expect(h.manager.getManifest(id)).toMatchObject({ provider: '', model: '' })
    const snapshot = h.manager.modelSnapshot(id)
    expect(snapshot).toMatchObject({
      provider: h.brain.currentProvider,
      model: h.brain.currentModel,
    })
    expect(sprite.runtime.brain.currentProvider).toBe(h.brain.currentProvider)
    expect(sprite.runtime.brain.currentModel).toBe(h.brain.currentModel)
  })

  it('rejects an unknown provider without persisting or switching', async () => {
    const h = await harness()
    const sprite = h.manager.create({ name: 'Atlas' })
    const id = sprite.manifest.id
    expect(() => h.manager.updateModel(id, { provider: 'nope', model: 'x' })).toThrow(
      /nope|unknown|未注册/i,
    )
    expect(sprite.runtime.brain.currentProvider).toBe('mock')
    expect(h.manager.getManifest(id)?.provider).toBe('')
  })

  it('persists thinking effort and can inherit it again', async () => {
    const h = await harness()
    const sprite = h.manager.create({ name: 'Atlas' })
    const id = sprite.manifest.id
    h.manager.updateModel(id, { thinkingEffort: 'high' })
    expect(sprite.runtime.brain.modelConfigSnapshot().thinking_effort).toBe('high')
    expect(h.manager.modelSnapshot(id)?.thinkingEffort).toBe('high')
    h.manager.updateModel(id, { thinkingEffort: null })
    expect(h.manager.modelSnapshot(id)?.thinkingEffort).toBe(
      h.brain.modelConfigSnapshot().thinking_effort,
    )
  })

  it('lets the main line switch a sprite through switch_model and the sprite tool', async () => {
    const h = await harness()
    const sprite = h.manager.create({ name: 'Atlas' })
    const id = sprite.manifest.id

    const tools = createSystemTools({
      brain: h.brain,
      shortTerm: sprite.runtime.shortTerm,
      state: sprite.runtime.state,
      inbox: sprite.runtime.inboxWatcher,
      onSwitchSpriteModel: (spriteId, provider, modelId) => {
        const updated = h.manager.updateModel(spriteId, { provider, model: modelId })
        return {
          spriteId: updated.manifest.id,
          name: updated.manifest.name,
          provider: updated.provider,
          model: updated.model,
        }
      },
    })
    const switchModel = tools.find((tool) => tool.definition.name === 'switch_model')
    expect(switchModel?.definition.parameters['properties']).toHaveProperty('sprite_id')
    const switched = await withLocale('zh-CN', () =>
      runTool(switchModel, { provider: 'alt', model_id: 'a1', sprite_id: `sprite:${id}` }),
    )
    expect(switched).toContain('Atlas')
    expect(switched).toContain('alt/a1')
    expect(h.manager.getManifest(id)?.provider).toBe('alt')

    // A reset through the same tool returns the sprite to the main line.
    const reset = await withLocale('zh-CN', () =>
      runTool(switchModel, { provider: '', sprite_id: id }),
    )
    expect(reset).toContain(
      withLocale('zh-CN', () =>
        tr('tool_result.system.sprite_model_inherited', {
          name: 'Atlas',
          sprite: spriteParticipantId(id),
          provider: h.brain.currentProvider,
          model: h.brain.currentModel,
        }),
      ),
    )
    expect(h.manager.getManifest(id)?.provider).toBe('')

    // A sprite's own switch_model tool has no sprite-target capability.
    const own = sprite.runtime.tools.get('switch_model')
    const denied = await withLocale('en', () =>
      runTool(own, { provider: 'alt', sprite_id: id }).catch((err: unknown) =>
        err instanceof Error ? err.message : String(err),
      ),
    )
    expect(denied).toContain(
      withLocale('en', () => tr('tool_result.system.sprite_model_forbidden')),
    )
  })

  it('updates provider, model, and thinking effort through sprite(action=update)', async () => {
    const h = await harness()
    const sprite = h.manager.create({ name: 'Atlas' })
    const id = sprite.manifest.id
    const bubbles = new BubbleStore({
      maxConcurrent: 2,
      logsDir: path.join(h.dataDir, 'logs'),
      workspaceRoot: h.dataDir,
      stateDir: path.join(h.dataDir, 'logs', 'bubbles'),
    })
    const spriteTool = createSpriteTools({ manager: h.manager, bubbles }).find(
      (tool) => tool.definition.name === 'sprite',
    )

    await runTool(spriteTool, {
      action: 'update',
      sprite_id: id,
      provider: 'alt',
      model: 'a1',
      thinking_effort: 'high',
    })
    expect(h.manager.getManifest(id)).toMatchObject({
      provider: 'alt',
      model: 'a1',
      thinking_effort: 'high',
    })
    expect(sprite.runtime.brain.currentProvider).toBe('alt')
    expect(sprite.runtime.brain.modelConfigSnapshot().thinking_effort).toBe('high')

    await runTool(spriteTool, {
      action: 'update',
      sprite_id: id,
      provider: '',
      model: '',
      thinking_effort: '',
    })
    expect(h.manager.getManifest(id)).toMatchObject({
      provider: '',
      model: '',
      thinking_effort: null,
    })
  })
})
