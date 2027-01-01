import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { catalogKeys, tr, withLocale } from '@coworker/i18n'
import { MemoryEngine, NoopEmbedder, InMemoryMemoryStore } from '@coworker/memory'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AlarmStore,
  Brain,
  BubbleStore,
  createAlarmTools,
  createBubbleTools,
  createCommunicateTools,
  createFileTools,
  createMemoryTools,
  createPersonaTools,
  createSystemTools,
  createTaskTools,
  createVisionTools,
  Identity,
  InboxWatcher,
  MockLLMProvider,
  PersonStore,
  ShortTermMemory,
  SystemPromptBuilder,
  TaskStore,
  type AgentState,
} from '../src/index.js'
import { BrowserSessionStore, createBrowserTools } from '../../../plugins/tool-browser/src/index.js'
import { CodeJobRunner, createCodeTools } from '../../../plugins/tool-code-exec/src/index.js'
import { trCodeExec } from '../../../plugins/tool-code-exec/src/i18n.js'
import { createWebTools } from '../../../plugins/tool-web-search/src/index.js'
import type { Tool, ToolDefinition } from '../src/tools/registry.js'
import { localizeToolDefinition } from '../src/tools/schema.js'
import { ToolRegistry } from '../src/tools/registry.js'

const CJK = /[\u3400-\u9fff]/

type ParameterSchema = { description?: string } & Record<string, unknown>

function props(def: ToolDefinition): Record<string, ParameterSchema> {
  return def.parameters['properties'] as Record<string, ParameterSchema>
}

function find(defs: ToolDefinition[], name: string): ToolDefinition {
  const found = defs.find((d) => d.name === name)
  if (!found) throw new Error(`tool ${name} not exposed`)
  return found
}

describe('tool schema localization from the tool_schema catalog (I1)', () => {
  const dirs: string[] = []
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-tool-schema-'))
  dirs.push(tmp)

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  const brain = new Brain('mock', 'm1')
  brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
  const shortTerm = new ShortTermMemory()
  const inbox = new InboxWatcher()
  const state: AgentState = {
    is_running: true,
    is_sleeping: false,
    paused: false,
    passive_mode: false,
    tick: true,
    idle_sleep_seconds: 30,
    current_provider: 'mock',
    current_model: 'm1',
    cycle_count: 0,
    setup_mode: false,
    restart_requested: false,
  }
  const memory = new MemoryEngine({
    store: new InMemoryMemoryStore(),
    embedder: new NoopEmbedder(),
  })

  const registry = new ToolRegistry()
  const allTools: Tool[] = [
    ...createFileTools(tmp),
    ...createMemoryTools(memory),
    ...createCodeTools(new CodeJobRunner(), tmp),
    ...createAlarmTools(new AlarmStore(':memory:')),
    ...createTaskTools(new TaskStore(':memory:')),
    ...createPersonaTools(new PersonStore(null)),
    ...createSystemTools({ brain, shortTerm, state, inbox }),
    ...createWebTools({}),
    ...createVisionTools({ brain, workspaceRoot: tmp }),
    ...createBrowserTools(new BrowserSessionStore({ screenshotsDir: path.join(tmp, 'shots') })),
    ...createCommunicateTools({ send: async () => 'sent', listConnections: () => [] }),
    ...createBubbleTools({
      store: new BubbleStore({ maxConcurrent: 2, timeoutResumeSeconds: 60 }),
      shortTerm,
      parentBrain: brain,
      fullRegistry: registry,
      systemPromptBuilder: new SystemPromptBuilder({
        identity: new Identity(path.join(tmp, 'identity')),
      }),
      inbox,
    }),
  ]
  for (const tool of allTools) registry.register(tool)

  const definitions = (locale: 'zh-CN' | 'en'): ToolDefinition[] =>
    withLocale(locale, () => registry.definitions())

  it('gives the same tool the zh-CN and en catalog descriptions', () => {
    const zh = withLocale('zh-CN', () => tr('tool_schema.description.read_file'))
    const en = withLocale('en', () => tr('tool_schema.description.read_file'))
    expect(zh).toBe('读取文本文件，支持分页。')
    expect(en).toBe('Read a text file with pagination support.')

    expect(find(definitions('zh-CN'), 'read_file').description).toBe(zh)
    expect(find(definitions('en'), 'read_file').description).toBe(en)
    expect(find(definitions('en'), 'read_file').description).not.toBe(zh)
  })

  it('localizes parameter descriptions, including array item fields', () => {
    const zhWrite = props(find(definitions('zh-CN'), 'write_file'))
    const enWrite = props(find(definitions('en'), 'write_file'))
    expect(zhWrite['old_string']?.description).toBe(
      withLocale('zh-CN', () => tr('tool_schema.parameter.write_file.old_string')),
    )
    expect(enWrite['old_string']?.description).toBe(
      withLocale('en', () => tr('tool_schema.parameter.write_file.old_string')),
    )

    const attachments = props(find(definitions('en'), 'communicate'))['attachments'] as {
      items: { properties: Record<string, { description?: string }> }
    }
    expect(attachments.items.properties['type']?.description).toBe(
      withLocale('en', () => tr('tool_schema.parameter.communicate.attachments.item.type')),
    )
    expect(props(find(definitions('zh-CN'), 'get_code_result'))['limit']?.description).toBe(
      withLocale('zh-CN', () => trCodeExec('tool_schema.parameter.get_code_result.limit')),
    )
  })

  it('adds catalog text to parameters that had no description of their own', () => {
    expect(props(find(definitions('zh-CN'), 'set_alarm'))['message']?.description).toBe(
      withLocale('zh-CN', () => tr('tool_schema.parameter.set_alarm.message')),
    )
    expect(props(find(definitions('en'), 'set_alarm'))['message']?.description).toBe(
      withLocale('en', () => tr('tool_schema.parameter.set_alarm.message')),
    )
  })

  it('keeps the definition text for tools and parameters the catalog does not describe', () => {
    // TS-only parameters: no catalog entry, so the fallback description survives in both locales.
    const timeoutMs = '页面加载超时毫秒数（默认 30000）'
    expect(props(find(definitions('zh-CN'), 'browser_open'))['timeout_ms']?.description).toBe(
      timeoutMs,
    )
    expect(props(find(definitions('en'), 'browser_open'))['timeout_ms']?.description).toBe(
      timeoutMs,
    )

    const custom: ToolDefinition = localizeToolDefinition({
      name: 'ts_only_tool',
      description: 'Custom tool description',
      parameters: {
        type: 'object',
        properties: {
          alpha: { type: 'string', description: 'Alpha parameter' },
          beta: { type: 'integer' },
        },
      },
    })
    expect(custom.description).toBe('Custom tool description')
    expect(props(custom)['alpha']?.description).toBe('Alpha parameter')
    expect(props(custom)['beta']?.description).toBeUndefined()
  })

  it('never shows Chinese tool descriptions under the en locale', () => {
    const catalogTools = new Set(
      catalogKeys('en')
        .filter((key) => key.startsWith('tool_schema.description.'))
        .map((key) => key.slice('tool_schema.description.'.length)),
    )
    const exposed = definitions('en')
    expect(exposed.filter((d) => catalogTools.has(d.name)).length).toBeGreaterThan(30)
    for (const def of exposed) {
      if (catalogTools.has(def.name)) {
        expect(def.description, def.name).not.toMatch(CJK)
      }
      for (const [name, schema] of Object.entries(props(def))) {
        const key = `tool_schema.parameter.${def.name}.${name}`
        const hasEntry = withLocale('en', () => tr(key)) !== key
        if (hasEntry) {
          expect(schema.description, key).toBe(withLocale('en', () => tr(key)))
          expect(schema.description, key).not.toMatch(CJK)
        }
      }
    }
  })

  it('returns copies and never mutates the registered definitions', () => {
    const tool = registry.get('read_file')
    const original = JSON.stringify(tool?.definition)
    const first = definitions('zh-CN')
    const second = definitions('zh-CN')
    expect(first).not.toBe(second)
    expect(first.map((d) => d.name)).toEqual(second.map((d) => d.name))
    expect(JSON.stringify(tool?.definition)).toBe(original)
    expect(tool?.definition).not.toBe(first[0])
    // Structural keys other than descriptions are preserved untouched.
    const write = find(first, 'write_file')
    expect(write.parameters['required']).toEqual(['path'])
    expect(props(write)['append']?.['type']).toBe('boolean')
    expect(props(find(first, 'execute_code'))['language']?.['enum']).toEqual([
      'node',
      'shell',
      'python',
    ])
  })
})
