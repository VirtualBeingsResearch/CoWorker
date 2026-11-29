import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryEngine, NoopEmbedder, SqliteMemoryStore } from '@coworker/memory'
import {
  AgentRuntime,
  Brain,
  configureLogging,
  flushLogging,
  Identity,
  MarkdownAssetLoader,
  MockLLMProvider,
  resetLogging,
  SystemPromptBuilder,
  loadMarkdownAsset,
  tr,
  withLocale,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-assets-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeSkill(root: string, dir: string, content: string): string {
  mkdirSync(path.join(root, dir), { recursive: true })
  const file = path.join(root, dir, 'SKILL.md')
  writeFileSync(file, content, 'utf8')
  return file
}

describe('Markdown asset load warnings', () => {
  it('reports why a file is unusable instead of failing silently', () => {
    const root = makeTempDir('reasons')
    const cases: Array<[string, string, string]> = [
      ['plain', 'just a body without frontmatter', 'assets.asset_frontmatter_missing'],
      ['unclosed', '---\nname: x\nbody continues', 'assets.asset_frontmatter_incomplete'],
      ['noname', '---\ndescription: x\n---\nbody', 'assets.name_missing'],
      ['broken', '---\nname: [unclosed\n---\nbody', 'assets.yaml_failed'],
    ]
    for (const [dir, content, key] of cases) {
      const file = writeSkill(root, dir, content)
      const warnings: string[] = []

      expect(loadMarkdownAsset(file, 'zh-CN', (message) => warnings.push(message))).toBeNull()

      expect(warnings).toHaveLength(1)
      // The message names the catalog's reason and the file; a YAML error adds
      // the parser's detail after the localized prefix.
      expect(warnings[0]!.startsWith(tr(key, { kind: 'Skill', path: file, error: '' }))).toBe(true)
      expect(warnings[0]).toContain(file)
    }
  })

  it('does not throw on broken YAML', () => {
    const root = makeTempDir('throw')
    const file = writeSkill(root, 'broken', '---\nname: [unclosed\n---\nbody')

    expect(() => loadMarkdownAsset(file)).not.toThrow()
    expect(() => new MarkdownAssetLoader(root, 'SKILL.md').loadAll()).not.toThrow()
  })

  it('loads a valid file without warnings and keeps the original when a companion is broken', () => {
    const root = makeTempDir('valid')
    const file = writeSkill(root, 'good', '---\nname: good\ndescription: d\n---\nbody')
    const warnings: string[] = []

    expect(loadMarkdownAsset(file, 'zh-CN', (m) => warnings.push(m))).toMatchObject({
      name: 'good',
      description: 'd',
    })
    expect(warnings).toEqual([])

    const companion = path.join(root, 'good', 'SKILL.en.md')
    writeFileSync(companion, '---\ndescription: [oops\n---\ntranslated', 'utf8')

    expect(loadMarkdownAsset(file, 'en', (m) => warnings.push(m))).toMatchObject({
      name: 'good',
      description: 'd',
      body: 'body',
    })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(companion)
  })

  it('keeps the first definition of a duplicated name and reports the second', () => {
    const root = makeTempDir('duplicate')
    writeSkill(root, 'a-first', '---\nname: same\ndescription: first\n---\nbody')
    const second = writeSkill(root, 'b-second', '---\nname: same\ndescription: second\n---\nbody')
    const loader = new MarkdownAssetLoader(root, 'SKILL.md')

    const skills = loader.loadAll()

    expect(skills.map((s) => s.description)).toEqual(['first'])
    expect(loader.consumeLoadWarnings()).toEqual([
      tr('assets.duplicate', { kind: 'Skill', name: 'same', path: second }),
    ])
  })

  it('reports each problem once, and again when it comes back', () => {
    const root = makeTempDir('once')
    const broken = writeSkill(root, 'broken', '---\nname: [unclosed\n---\nbody')
    writeSkill(root, 'good', '---\nname: good\n---\nbody')
    const loader = new MarkdownAssetLoader(root, 'SKILL.md')
    const missing = loadMarkdownAsset(broken, 'zh-CN', (m) => m)
    expect(missing).toBeNull()

    loader.loadAll()
    const first = loader.consumeLoadWarnings()
    expect(first).toHaveLength(1)

    // Nothing changed: rebuilding the prompt does not report it again.
    loader.loadAll()
    loader.loadAll()
    expect(loader.consumeLoadWarnings()).toEqual([])

    // Fixed: no warning, and the earlier one is not repeated.
    writeFileSync(broken, '---\nname: fixed\n---\nbody', 'utf8')
    loader.loadAll()
    expect(loader.list().map((s) => s.name)).toEqual(['fixed', 'good'])
    expect(loader.consumeLoadWarnings()).toEqual([])

    // Broken again in a new way: reported again with the new reason.
    writeFileSync(broken, 'no frontmatter this time', 'utf8')
    loader.loadAll()
    const again = loader.consumeLoadWarnings()
    expect(again).toHaveLength(1)
    expect(again[0]).toBe(tr('assets.asset_frontmatter_missing', { kind: 'Skill', path: broken }))
  })

  it('writes a load warning to the console once per problem, and the loaded names only to the file', async () => {
    const root = makeTempDir('logged')
    const broken = writeSkill(root, 'broken', '---\nname: [unclosed\n---\nbody')
    writeSkill(root, 'good', '---\nname: good\n---\nbody')
    const logFile = path.join(root, 'runtime.log')
    const lines: string[] = []
    configureLogging({
      filePath: logFile,
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    try {
      const loader = new MarkdownAssetLoader(root, 'SKILL.md')
      loader.loadAll()
      loader.loadAll()

      // Python wrote it on every load; one that stays broken is written once.
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain(
        `WARNING  | [core.assets] ${tr('assets.yaml_failed', { kind: 'Skill', path: broken, error: '' })}`,
      )
      // What was loaded is detail for the file.
      await flushLogging()
      const file = readFileSync(logFile, 'utf8')
      expect(file).toContain('DEBUG    | core.assets | Loaded 1 skills {"names":["good"]}')
    } finally {
      resetLogging()
    }
  })

  it('names palaces in palace warnings', () => {
    const root = makeTempDir('palace')
    mkdirSync(path.join(root, 'p'), { recursive: true })
    const file = path.join(root, 'p', 'PALACE.md')
    writeFileSync(file, 'no frontmatter', 'utf8')
    const loader = new MarkdownAssetLoader(root, 'PALACE.md')

    loader.loadAll()

    expect(loader.consumeLoadWarnings()).toEqual([
      tr('assets.asset_frontmatter_missing', { kind: 'Palace', path: file }),
    ])
  })
})

describe('skill warnings in the main loop', () => {
  async function runtimeWithSkills(skillsDir: string) {
    const memory = new MemoryEngine({
      store: new SqliteMemoryStore(':memory:'),
      embedder: new NoopEmbedder(),
    })
    await memory.init()
    cleanups.push(() => memory.close())
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
    const identityDir = path.join(skillsDir, '..', 'identity')
    const builder = new SystemPromptBuilder({
      identity: new Identity(identityDir),
      skills: new MarkdownAssetLoader(skillsDir, 'SKILL.md'),
    })
    const runtime = new AgentRuntime({
      brain,
      memory,
      systemPromptBuilder: builder,
      autoRecallEnabled: false,
    })
    cleanups.push(() => runtime.close())
    return runtime
  }

  const step = (runtime: AgentRuntime) => {
    runtime.enqueue({ sender_id: 'u', content: 'hi', conversation_id: null, source: 'rest' })
    return runtime.stepOnce()
  }

  it('tells the model once that a skill failed to load', async () => {
    const skillsDir = path.join(makeTempDir('loop'), 'skills')
    writeSkill(skillsDir, 'good', '---\nname: good\ndescription: usable\n---\nbody')
    writeSkill(skillsDir, 'bad', '---\nname: [unclosed\n---\nbody')
    const runtime = await runtimeWithSkills(skillsDir)

    await step(runtime)

    const warnings = () => runtime.shortTerm.all().filter((m) => m.source === 'skill_warning')
    expect(warnings()).toHaveLength(1)
    const content = String(warnings()[0]!.content)
    expect(content.startsWith(tr('loop.skill_warning_title'))).toBe(true)
    const yamlPrefix = tr('assets.yaml_failed', {
      kind: 'Skill',
      path: path.join(skillsDir, 'bad', 'SKILL.md'),
      error: '',
    })
    expect(content.includes(`- ${yamlPrefix}`)).toBe(true)
    expect(content.endsWith(tr('loop.skill_warning_tail'))).toBe(true)
    // The broken skill is not offered; the good one is.
    expect(runtime.systemPromptBuilder?.build()).toContain('good')
    expect(runtime.systemPromptBuilder?.build()).not.toContain('name: bad')

    // A later cycle does not repeat the notice.
    await step(runtime)
    expect(warnings()).toHaveLength(1)
  })

  it('exposes the queued skill warnings through the prompt builder only once', () => {
    const skillsDir = path.join(makeTempDir('builder'), 'skills')
    writeSkill(skillsDir, 'bad', 'no frontmatter')
    const builder = new SystemPromptBuilder({
      identity: new Identity(path.join(skillsDir, '..', 'identity')),
      skills: new MarkdownAssetLoader(skillsDir, 'SKILL.md'),
    })

    builder.build()
    const first = builder.consumeSkillLoadWarnings()
    expect(first).toHaveLength(1)
    expect(first[0]).toBe(
      tr('assets.asset_frontmatter_missing', {
        kind: 'Skill',
        path: path.join(skillsDir, 'bad', 'SKILL.md'),
      }),
    )
    // The cached prompt is not rebuilt, so nothing is reported again.
    builder.build()
    expect(builder.consumeSkillLoadWarnings()).toEqual([])
  })

  it('reports warnings in the locale of the build', () => {
    const skillsDir = path.join(makeTempDir('locale'), 'skills')
    const file = writeSkill(skillsDir, 'bad', 'no frontmatter')
    const warnings: string[] = []
    loadMarkdownAsset(file, 'en', (m) => warnings.push(m))
    expect(warnings[0]).toBe(
      withLocale('en', () => tr('assets.asset_frontmatter_missing', { kind: 'Skill', path: file })),
    )
  })
})
