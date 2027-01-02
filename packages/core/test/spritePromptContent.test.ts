import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { withLocale } from '@coworker/i18n'
import { trIm } from '../../../plugins/im/src/i18n.js'
import { FileMemoryStore, MemoryEngine, NoopEmbedder } from '@coworker/memory'
import {
  Brain,
  Identity,
  makeSpriteManifest,
  MockLLMProvider,
  SpriteSystemPromptBuilder,
  SystemPromptBuilder,
  SpriteManager,
  type SpriteManifest,
  spriteIdentityDir,
  spriteThinkingPath,
  tr,
  type LLMCompleteRequest,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-sprite-prompt-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function createManager(options: {
  dataDir: string
  channelInstructions?: string[] | (() => string[])
  startLoops?: boolean
  reply?: (request: LLMCompleteRequest) => string
}): Promise<SpriteManager> {
  const brain = new Brain('mock', 'm1', { retryBackoffMs: 0, messageTimePrefix: false })
  brain.registerProvider(
    new MockLLMProvider('mock', 'm1', (request) => options.reply?.(request) ?? 'Acknowledged.'),
  )
  const memory = new MemoryEngine({
    store: new FileMemoryStore(path.join(options.dataDir, 'memory')),
    embedder: new NoopEmbedder(),
  })
  await memory.init()
  cleanups.push(async () => memory.close())
  const channelInstructions = options.channelInstructions
  const manager = new SpriteManager({
    dataDir: options.dataDir,
    brain,
    memory,
    workspaceRoot: options.dataDir,
    hostName: 'Aster',
    locale: 'en',
    maxActiveSprites: 10,
    startLoops: options.startLoops ?? false,
    channelInstructions:
      typeof channelInstructions === 'function'
        ? channelInstructions
        : channelInstructions
          ? () => channelInstructions
          : undefined,
  })
  cleanups.push(async () => manager.stopAll())
  return manager
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('the sprite prompt', () => {
  it.each(['en', 'zh-CN'] as const)(
    'includes enabled IM instructions once for both actors in %s',
    (locale) => {
      const dir = tempDir('im')
      const im = withLocale(locale, () => trIm('prompt.channel.im'))
      expect(im.split('\n')[0]).toBe(
        locale === 'en' ? 'IM network (im-proto):' : 'IM 网络（im-proto）：',
      )
      for (const channelInstructions of [[], [im]]) {
        const options = {
          identity: new Identity(dir),
          locale,
          channelInstructions,
          thinkingPath: path.join(dir, 'thinking.md'),
        }
        const main = new SystemPromptBuilder(options)
        const sprite = new SpriteSystemPromptBuilder({
          ...options,
          identityDirectory: dir,
          workspacePath: dir,
          manifest: makeSpriteManifest({ id: 'scout', name: 'Scout' }),
        })
        for (const builder of [main, sprite]) {
          expect(builder.build().split(im)).toHaveLength(1 + channelInstructions.length)
        }
      }
    },
  )

  it('tells the sprite its own files, who it is, and the channel rules', async () => {
    const dataDir = tempDir('prompt')
    const manager = await createManager({
      dataDir,
      channelInstructions: ['WeCom: copy the participant_id exactly.'],
    })
    const manifest: SpriteManifest = manager.create({
      name: 'Athena',
      nameMeaning: 'goddess of wisdom',
      role: 'Keeps the archive',
    }).manifest
    const prompt = manager.get(manifest.id)!.runtime.systemPromptBuilder!.build()

    // Its own files by their real paths, so `data/thinking.md` is never a habit.
    expect(prompt).toContain(spriteThinkingPath(dataDir, manifest.id))
    expect(prompt).toContain(spriteIdentityDir(dataDir, manifest.id))
    expect(prompt).toContain(
      withLocale('en', () =>
        tr('sprite.prompt.own_files', {
          thinking: spriteThinkingPath(dataDir, manifest.id),
          identity_dir: spriteIdentityDir(dataDir, manifest.id),
          host: 'Aster',
        }),
      ),
    )
    // Who it is and how to reach its host, whatever the template does.
    expect(prompt).toContain(`sprite:${manifest.id}`)
    expect(prompt).toContain(
      withLocale('en', () => tr('sprite.prompt.named_by', { host: 'Aster' })),
    )
    // The main line's disciplines it shares, and the host's address to report to.
    expect(prompt).toContain("communicate(participant_id='main'")
    expect(prompt).toContain('Check the focus before replying')
    // The channel rules, since it may answer a handed-over conversation.
    expect(prompt).toContain('[CHANNELS]')
    expect(prompt).toContain('WeCom: copy the participant_id exactly.')
    expect(prompt).not.toContain('{{host}}')
    // The channel section sits between what it may do and its own framework.
    expect(prompt.indexOf('[AUTHORIZATION]')).toBeLessThan(prompt.indexOf('[CHANNELS]'))
    expect(prompt.indexOf('[CHANNELS]')).toBeLessThan(prompt.indexOf('[LANGUAGE_POLICY]'))

    // Without channels there is no empty channel section.
    const plain = await createManager({ dataDir: tempDir('prompt-plain') })
    const quiet = plain.create({ name: 'Lantern Keeper' }).manifest
    const quietPrompt = plain.get(quiet.id)!.runtime.systemPromptBuilder!.build()
    expect(quietPrompt).not.toContain('[CHANNELS]')

    // Dynamic channelInstructions callbacks update cached sprite prompts when plugin state toggles.
    let activeInstructions = ['Plugin Alpha: use alpha:* addresses.']
    const dynamicManager = await createManager({
      dataDir: tempDir('prompt-dynamic'),
      channelInstructions: () => activeInstructions,
    })
    const dynamicSprite = dynamicManager.create({ name: 'Signal Scout' }).manifest
    const dynamicBuilder = dynamicManager.get(dynamicSprite.id)!.runtime.systemPromptBuilder!
    expect(dynamicBuilder.build()).toContain('Plugin Alpha: use alpha:* addresses.')

    activeInstructions = []
    expect(dynamicBuilder.build()).not.toContain('Plugin Alpha: use alpha:* addresses.')
    expect(dynamicBuilder.build()).not.toContain('[CHANNELS]')

    activeInstructions = ['Plugin Beta: use beta:* addresses.']
    expect(dynamicBuilder.build()).toContain('Plugin Beta: use beta:* addresses.')
  })
})

describe('a sprite that answers in text alone', () => {
  it('gets the same correction as the main line instead of a silently lost reply', async () => {
    const dataDir = tempDir('no-tool')
    const requests: LLMCompleteRequest[] = []
    const manager = await createManager({
      dataDir,
      startLoops: true,
      reply: (request) => {
        requests.push(request)
        return 'Here is what I found.'
      },
    })
    const manifest = manager.create({
      name: 'Reef Watcher',
      role: 'Answers reef questions',
    }).manifest
    const runtime = manager.get(manifest.id)!.runtime
    manager.deliverWebChatMessage(manifest.id, {
      senderId: 'w:caretaker',
      content: 'How is the reef?',
    })
    // Text reaches nobody, so the turn does not end there: the sprite is told
    // to use a tool, as the main line is, and asked again.
    await waitFor(() => requests.length >= 2)
    const seen = runtime.shortTerm.all().map((message) => String(message.content ?? ''))
    expect(seen).toContain(tr('loop.tool_required'))
  })
})

describe('a sprite working from a suggested directory', () => {
  it('keeps the path guidance advisory for file tools and the prompt', async () => {
    const dataDir = tempDir('files')
    const outsideDir = tempDir('outside')
    const suggested = path.join(dataDir, 'suggested-work')
    const hostThinking = path.join(dataDir, 'thinking.md')
    writeFileSync(hostThinking, 'the host thinks')
    const manager = await createManager({ dataDir })
    const athena = manager.create({ name: 'Athena', workspacePath: suggested }).manifest
    const lantern = manager.create({ name: 'Lantern Keeper' }).manifest
    const tools = manager.get(athena.id)!.runtime.tools
    const write = (target: string) =>
      tools.invoke('w1', 'write_file', { path: target, content: 'mine now' }, {})

    // Absolute reads and writes outside the suggested directory are allowed.
    const outsideFile = path.join(outsideDir, 'outside.txt')
    writeFileSync(outsideFile, 'outside before')
    const read = await tools.invoke('r1', 'read_file', { path: outsideFile }, {})
    expect(read.is_error).toBe(false)
    expect(read.content).toContain('outside before')
    const outsideWrite = await write(outsideFile)
    expect(outsideWrite.is_error).toBe(false)
    expect(readFileSync(outsideFile, 'utf8')).toBe('mine now')

    // Relative paths still start from the suggested working directory.
    const relativeWrite = await write('relative.txt')
    expect(relativeWrite.is_error).toBe(false)
    expect(readFileSync(path.join(suggested, 'relative.txt'), 'utf8')).toBe('mine now')

    // Host and peer state are guidance in the prompt, not hard write blocks.
    const hostWrite = await write(hostThinking)
    expect(hostWrite.is_error).toBe(false)
    expect(readFileSync(hostThinking, 'utf8')).toBe('mine now')
    const other = path.join(spriteIdentityDir(dataDir, lantern.id), 'name.txt')
    const peerWrite = await write(other)
    expect(peerWrite.is_error).toBe(false)
    expect(readFileSync(other, 'utf8')).toBe('mine now')

    const prompt = manager.get(athena.id)!.runtime.systemPromptBuilder!.build()
    expect(prompt).toContain(
      withLocale('en', () => tr('sprite.prompt.workspace', { path: suggested })),
    )
    expect(prompt).toContain(
      withLocale('en', () =>
        tr('sprite.prompt.own_files', {
          thinking: spriteThinkingPath(dataDir, athena.id),
          identity_dir: spriteIdentityDir(dataDir, athena.id),
          host: 'Aster',
        }),
      ),
    )
    expect(prompt).toContain('suggested working directory')
    expect(prompt).toContain('not a limit on accessing other paths')
  })

  it('allows file triggers outside the suggested working directory', async () => {
    const dataDir = tempDir('trigger')
    const outsideDir = tempDir('outside-trigger')
    const watched = path.join(outsideDir, 'watched.txt')
    writeFileSync(watched, 'before')
    const manager = await createManager({ dataDir })
    const sprite = manager.create({
      name: 'Watcher',
      workspacePath: path.join(dataDir, 'suggested-work'),
    })

    const result = await sprite.runtime.tools.invoke(
      'a1',
      'set_alarm',
      {
        message: 'a file outside the suggested directory changed',
        trigger: { kind: 'file', paths: [watched], events: ['modify'] },
      },
      {},
    )
    expect(result.is_error).toBe(false)
    expect(sprite.alarms.listRecords({ kind: 'file' })).toHaveLength(1)
  })
})
