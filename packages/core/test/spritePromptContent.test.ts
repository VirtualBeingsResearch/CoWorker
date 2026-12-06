import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { withLocale } from '@coworker/i18n'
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
  spriteDirectory,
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
  hostPrivatePaths?: string[]
  channelInstructions?: string[]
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
    hostPrivatePaths: options.hostPrivatePaths,
    channelInstructions: channelInstructions ? () => channelInstructions : undefined,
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
      const im = withLocale(locale, () => tr('prompt.channel.im'))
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
    // The channel section sits between what it may do and its own framework.
    expect(prompt.indexOf('[AUTHORIZATION]')).toBeLessThan(prompt.indexOf('[CHANNELS]'))
    expect(prompt.indexOf('[CHANNELS]')).toBeLessThan(prompt.indexOf('[LANGUAGE_POLICY]'))

    // Without channels there is no empty channel section.
    const plain = await createManager({ dataDir: tempDir('prompt-plain') })
    const quiet = plain.create({ name: 'Lantern Keeper' }).manifest
    const quietPrompt = plain.get(quiet.id)!.runtime.systemPromptBuilder!.build()
    expect(quietPrompt).not.toContain('[CHANNELS]')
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

describe('a sprite writing files in the shared workspace', () => {
  it('may write its own files and the workspace, but not the host mind or another sprite', async () => {
    const dataDir = tempDir('files')
    const hostThinking = path.join(dataDir, 'thinking.md')
    const hostIdentity = path.join(dataDir, 'identity')
    const hostTasks = path.join(dataDir, 'tasks.json')
    const manager = await createManager({
      dataDir,
      hostPrivatePaths: [hostThinking, hostIdentity, hostTasks],
    })
    const athena = manager.create({ name: 'Athena' }).manifest
    const lantern = manager.create({ name: 'Lantern Keeper' }).manifest
    const tools = manager.get(athena.id)!.runtime.tools
    const write = (target: string) =>
      tools.invoke('w1', 'write_file', { path: target, content: 'mine now' }, {})
    const hint = tr('sprite.write_denied_hint', { path: spriteDirectory(dataDir, athena.id) })

    // The host's mind, identity, and tasks are out of reach.
    for (const denied of [hostThinking, path.join(hostIdentity, 'personality.md'), hostTasks]) {
      const result = await write(denied)
      expect(result.is_error).toBe(true)
      expect(result.content).toBe(
        tr('tools.framework.execution_error', {
          error: tr('tool_result.file.write_denied', { path: denied, hint }),
        }),
      )
    }
    expect(exists(hostThinking)).toBe(false)
    // Neither is another sprite's directory.
    const other = path.join(spriteIdentityDir(dataDir, lantern.id), 'name.txt')
    const refused = await write(other)
    expect(refused.is_error).toBe(true)
    expect(readFileSync(other, 'utf8').trim()).toBe('Lantern Keeper')
    // Its own files and the workspace stay writable.
    expect((await write(spriteThinkingPath(dataDir, athena.id))).is_error).toBe(false)
    expect((await write(path.join(dataDir, 'notes.md'))).is_error).toBe(false)
    expect(readFileSync(spriteThinkingPath(dataDir, athena.id), 'utf8')).toBe('mine now')
    expect(readFileSync(path.join(dataDir, 'notes.md'), 'utf8')).toBe('mine now')
    // Reading the host is not writing it.
    writeFileSync(hostThinking, 'the host thinks')
    const read = await tools.invoke('r1', 'read_file', { path: hostThinking }, {})
    expect(read.is_error).toBe(false)
    expect(read.content).toContain('the host thinks')
  })
})

function exists(file: string): boolean {
  try {
    readFileSync(file)
    return true
  } catch {
    return false
  }
}
