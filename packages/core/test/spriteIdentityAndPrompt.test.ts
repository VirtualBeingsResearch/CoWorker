import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { withLocale } from '@coworker/i18n'
import { FileMemoryStore, MemoryEngine, NoopEmbedder } from '@coworker/memory'
import {
  Brain,
  BubbleStore,
  createPromptTemplateToolkit,
  createSpriteTools,
  DEFAULT_SPRITE_SYSTEM_PROMPT_TEMPLATE,
  MockLLMProvider,
  normalizeSpriteManifest,
  readSpriteManifest,
  SpriteManager,
  SpriteManifestError,
  type SpriteManifest,
  type SpritePromptTemplateError,
  type SpriteSystemPromptBuilder,
  spriteDirectory,
  SPRITE_MANIFEST_VERSION,
  SPRITE_SYSTEM_PROMPT_VARIABLES,
  tr,
  validateSpritePromptTemplate,
  writeSpriteManifest,
  type LLMCompleteRequest,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-sprite-identity-${prefix}-`))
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

/** A manager whose main line is called "Aster"; every sprite is a sibling. */
async function createManager(options: { dataDir: string; maxActiveSprites?: number }) {
  const requests: LLMCompleteRequest[] = []
  const brain = new Brain('mock', 'm1')
  brain.registerProvider(
    new MockLLMProvider('mock', 'm1', (request) => {
      requests.push(request)
      return 'Acknowledged.'
    }),
  )
  const manager = new SpriteManager({
    dataDir: options.dataDir,
    memory: await createMemory(options.dataDir),
    brain,
    workspaceRoot: options.dataDir,
    hostName: 'Aster',
    maxActiveSprites: options.maxActiveSprites,
    locale: 'en',
    startLoops: false,
  })
  cleanups.push(async () => manager.stopAll())
  return manager
}

describe('sprite naming', () => {
  it("refuses a sibling's name, the host's own name, an address, and an overlong name", async () => {
    const manager = await createManager({ dataDir: tempDir('names'), maxActiveSprites: 20 })
    manager.create({ name: 'Athena', role: 'keeps the archive' })

    // A name is one name however it is spaced or cased.
    expect(() => manager.create({ name: '  athena  ' })).toThrow(
      tr('sprite.name_taken', { name: 'athena', names: 'Athena' }),
    )
    expect(() => manager.create({ name: 'ASTER' })).toThrow(
      tr('sprite.name_is_host', { name: 'ASTER' }),
    )
    for (const reserved of ['main', '主线', 'admin:direct', 'sprite:spr_x', 'openai:control']) {
      expect(() => manager.create({ name: reserved })).toThrow(
        tr('sprite.name_reserved', { name: reserved }),
      )
    }
    expect(() => manager.create({ name: 'x'.repeat(33) })).toThrow(
      tr('sprite.name_too_long', { name: 'x'.repeat(33), max: '32' }),
    )
    expect(() => manager.create({ name: '   ' })).toThrow(tr('sprite.name_required'))
    expect(manager.list().map((manifest) => manifest.name)).toEqual(['Athena'])

    // The name is stored with its whitespace collapsed.
    const lantern = manager.create({ name: '  Lantern   Keeper  ' }).manifest
    expect(lantern.name).toBe('Lantern Keeper')
  })

  it('applies the same checks to a rename, without colliding with the name it already has', async () => {
    const dataDir = tempDir('rename')
    const manager = await createManager({ dataDir, maxActiveSprites: 20 })
    const first = manager.create({ name: 'Athena' }).manifest
    manager.create({ name: 'Lantern Keeper' })

    expect(manager.update(first.id, { name: 'athena' }).name).toBe('athena')
    expect(() => manager.update(first.id, { name: 'Lantern Keeper' })).toThrow(
      tr('sprite.name_taken', { name: 'Lantern Keeper', names: 'Lantern Keeper' }),
    )
    expect(() => manager.update(first.id, { name: 'Aster' })).toThrow(
      tr('sprite.name_is_host', { name: 'Aster' }),
    )
    // The identity file follows the name, so the prompt reads the new one.
    const renamed = manager.update(first.id, { name: '  Nova  ' })
    expect(renamed.name).toBe('Nova')
    expect(
      readFileSync(
        path.join(spriteDirectory(dataDir, first.id), 'identity', 'name.txt'),
        'utf8',
      ).trim(),
    ).toBe('Nova')
  })
})

describe('sprite prompt template', () => {
  const createAthena = (manager: SpriteManager, promptTemplate = ''): SpriteManifest =>
    manager.create({
      name: 'Athena',
      nameMeaning: 'goddess of wisdom',
      role: 'keeps the archive',
      systemPromptOverlay: 'Always cite sources.',
      promptTemplate,
    }).manifest

  const builderOf = (manager: SpriteManager, manifest: SpriteManifest): SpriteSystemPromptBuilder =>
    manager.get(manifest.id)!.runtime.systemPromptBuilder as SpriteSystemPromptBuilder

  /** The manager builds in English; so do the strings it is compared with. */
  const meaningLine = (meaning: string): string =>
    withLocale('en', () => tr('sprite.prompt.name_meaning', { meaning }))

  it('opens the default layout with the overlay and tells the sprite what its name means', async () => {
    const manager = await createManager({ dataDir: tempDir('default-layout') })
    const manifest = createAthena(manager)
    const builder = builderOf(manager, manifest)
    const prompt = builder.build()

    expect(manifest.prompt_template).toBe('')
    expect(builder.hasCustomTemplate).toBe(false)
    expect(builder.activeTemplate).toBe(DEFAULT_SPRITE_SYSTEM_PROMPT_TEMPLATE)
    // The main line's words for this sprite come before anything else.
    expect(prompt.startsWith('Always cite sources.')).toBe(true)
    expect(prompt.indexOf('Always cite sources.')).toBeLessThan(prompt.indexOf('[IDENTITY]'))
    expect(prompt).toContain(meaningLine('goddess of wisdom'))
    expect(prompt).toContain('keeps the archive')
    for (const section of [
      '[PARTNERSHIP]',
      '[GUIDELINES]',
      '[AUTHORIZATION]',
      '[LANGUAGE_POLICY]',
    ]) {
      expect(prompt).toContain(section)
    }
    expect(builder.sectionPreviews().map((preview) => preview.name)).toEqual([
      ...SPRITE_SYSTEM_PROMPT_VARIABLES,
    ])
  })

  it('renders a custom template in its own order and keeps the overlay when the template drops it', async () => {
    const manager = await createManager({ dataDir: tempDir('custom-layout') })
    const manifest = createAthena(
      manager,
      '{{IDENTITY}}\n\nYou answer in the shortest complete form.\n\n{{LANGUAGE_POLICY}}\n\n{{GUIDELINES}}',
    )
    const builder = builderOf(manager, manifest)
    const prompt = builder.build()

    expect(builder.hasCustomTemplate).toBe(true)
    expect(prompt.startsWith('[IDENTITY]')).toBe(true)
    expect(prompt).toContain('You answer in the shortest complete form.')
    expect(prompt.indexOf('You answer in the shortest complete form.')).toBeLessThan(
      prompt.indexOf('[GUIDELINES]'),
    )
    expect(prompt).not.toContain('[PARTNERSHIP]')
    // No room was left for the overlay, so it moved into the identity instead of vanishing.
    expect(prompt.match(/Always cite sources\./g)).toHaveLength(1)
    expect(prompt.indexOf('Always cite sources.')).toBeLessThan(
      prompt.indexOf('You answer in the shortest complete form.'),
    )
  })

  it('rejects a template that drops a mandatory section, names an unknown variable, or shares a line', async () => {
    const missing = (() => {
      try {
        validateSpritePromptTemplate('{{IDENTITY}}\n\n{{LANGUAGE_POLICY}}')
      } catch (err) {
        return err as SpritePromptTemplateError
      }
      return null
    })()
    expect(missing).toMatchObject({ code: 'missing_variable', variable: 'GUIDELINES' })
    for (const [template, code, variable] of [
      ['{{IDENTITY}}\n{{GUIDELINES}}\n{{LANGUAGE_POLICY}}\n{{MOOD}}', 'unknown_variable', 'MOOD'],
      ['Hello {{IDENTITY}}', 'standalone_variable', 'IDENTITY'],
      ['{{IDENTITY}}\n{{IDENTITY}}', 'duplicate_variable', 'IDENTITY'],
    ] as const) {
      expect(() => validateSpritePromptTemplate(template)).toThrow(
        expect.objectContaining({ code, variable }) as unknown as Error,
      )
    }
    // The body-only form of a mandatory section counts as keeping it.
    expect(
      validateSpritePromptTemplate('{{IDENTITY_CONTENT}}\n{{GUIDELINES}}\n{{LANGUAGE_POLICY}}'),
    ).not.toBe('')

    const manager = await createManager({ dataDir: tempDir('invalid-layout') })
    expect(() => createAthena(manager, '{{IDENTITY}}')).toThrow(
      tr('sprite.prompt_template_invalid', { code: 'missing_variable', variable: 'GUIDELINES' }),
    )
    expect(manager.list()).toHaveLength(0)
  })

  it('changes the prompt of an existing sprite at once, and an empty template returns to the default', async () => {
    const dataDir = tempDir('update-layout')
    const manager = await createManager({ dataDir })
    const manifest = createAthena(manager)
    const builder = builderOf(manager, manifest)

    manager.update(manifest.id, {
      role: 'maps the unknown',
      nameMeaning: 'the torch',
      promptTemplate: '{{GUIDELINES}}\n\n{{IDENTITY}}\n\n{{LANGUAGE_POLICY}}',
    })
    expect(builder.build().startsWith('[GUIDELINES]')).toBe(true)
    expect(builder.build()).toContain('maps the unknown')
    expect(builder.build()).toContain(meaningLine('the torch'))
    expect(builder.activeTemplate).toBe('{{GUIDELINES}}\n\n{{IDENTITY}}\n\n{{LANGUAGE_POLICY}}')

    manager.update(manifest.id, { promptTemplate: '' })
    expect(builder.hasCustomTemplate).toBe(false)
    expect(builder.build().startsWith('Always cite sources.')).toBe(true)

    expect(() => manager.update(manifest.id, { promptTemplate: '{{IDENTITY}}' })).toThrow(
      tr('sprite.prompt_template_invalid', { code: 'missing_variable', variable: 'GUIDELINES' }),
    )
    expect(readSpriteManifest(dataDir, manifest.id)!.prompt_template).toBe('')
  })

  it('leaves the main line template rules as they were', () => {
    const toolkit = createPromptTemplateToolkit(['ALPHA', 'BETA'])
    expect(toolkit.defaultTemplate).toBe('{{ALPHA}}\n\n{{BETA}}')
    expect(toolkit.validate('')).toBe('')
    expect(() => toolkit.validate('{{ALPHA_CONTENT}}\n{{ALPHA}}')).toThrow(
      'conflicting_variable:ALPHA',
    )
    expect(toolkit.render('{{BETA}}\n\n{{ALPHA}}', { ALPHA: '[A]\na', BETA: '[B]\nb' })).toBe(
      '[B]\nb\n\n[A]\na\n',
    )
  })
})

describe('sprite manifest schema', () => {
  it('reads a version 1 manifest, fills the fields it never had, and writes version 2', async () => {
    const dataDir = tempDir('manifest')
    const directory = spriteDirectory(dataDir, 'spr_old')
    mkdirSync(directory, { recursive: true })
    writeFileSync(
      path.join(directory, 'manifest.json'),
      JSON.stringify({
        version: 1,
        id: 'spr_old',
        name: 'Reef Researcher',
        role: 'Studies reef conditions',
        status: 'active',
        system_prompt_overlay: '',
        provider: '',
        model: '',
        thinking_effort: null,
        palaces: [],
        workspace_path: '',
        authorized_participants: [],
        promoted_from_bubble_id: null,
        allow_tick: false,
        enable_periodic_subconscious: false,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        archived_at: null,
      }),
    )
    const upgraded = readSpriteManifest(dataDir, 'spr_old')!
    expect(upgraded).toMatchObject({
      version: SPRITE_MANIFEST_VERSION,
      name_meaning: '',
      prompt_template: '',
      bound_participants: [],
    })
    // A restart after the upgrade reads the same sprite from the file it wrote.
    writeSpriteManifest(dataDir, upgraded)
    expect(JSON.parse(readFileSync(path.join(directory, 'manifest.json'), 'utf8'))['version']).toBe(
      SPRITE_MANIFEST_VERSION,
    )
    expect(readSpriteManifest(dataDir, 'spr_old')!.name).toBe('Reef Researcher')
    expect(() => normalizeSpriteManifest({ version: 99 })).toThrow(SpriteManifestError)
  })
})

describe('the sprite tool', () => {
  it('updates a sprite and lists one through the single tool', async () => {
    const manager = await createManager({ dataDir: tempDir('tool') })
    const tool = createSpriteTools({ manager, bubbles: new BubbleStore() })[0]!
    expect(tool.definition.name).toBe('sprite')
    const manifest = manager.create({ name: 'Athena', role: 'keeps the archive' }).manifest

    await expect(tool.execute({ action: 'update', sprite_id: manifest.id }, {})).rejects.toThrow(
      tr('tool_result.sprite.update_nothing'),
    )
    const updated = await tool.execute(
      {
        action: 'update',
        sprite_id: manifest.id,
        name_meaning: 'goddess of wisdom',
        role: 'maps the unknown',
      },
      {},
    )
    expect(updated).toBe(
      tr('tool_result.sprite.update_success', {
        name: 'Athena',
        sprite: `sprite:${manifest.id}`,
        fields: `${tr('tool_result.sprite.field_name_meaning')}, ${tr('tool_result.sprite.field_role')}`,
      }),
    )
    expect(manager.getManifest(manifest.id)).toMatchObject({
      name_meaning: 'goddess of wisdom',
      role: 'maps the unknown',
    })

    const listed = await tool.execute({ action: 'list', sprite_id: manifest.id }, {})
    expect(String(listed)).toContain('maps the unknown')
    expect(String(listed).split('\n')).toHaveLength(1)

    await expect(tool.execute({ action: 'delete', sprite_id: manifest.id }, {})).rejects.toThrow(
      tr('tool_result.sprite.unknown_action', { action: 'delete' }),
    )
    // The naming rules reach the tool unchanged.
    await expect(
      tool.execute({ action: 'update', sprite_id: manifest.id, name: 'Aster' }, {}),
    ).rejects.toThrow(tr('sprite.name_is_host', { name: 'Aster' }))
  })
})
