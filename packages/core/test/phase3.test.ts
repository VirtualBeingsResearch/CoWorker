import { existsSync, mkdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryEngine, NoopEmbedder, InMemoryMemoryStore } from '@coworker/memory'
import {
  Brain,
  createMemoryTools,
  MockLLMProvider,
  ToolRegistry,
  type LLMCompleteRequest,
} from '../src/index.js'
import {
  BrowserSessionStore,
  createBrowserTools,
  type BrowserDriver,
  type BrowserPage,
} from '../../../plugins/tool-browser/src/index.js'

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
    `coworker-phase3-${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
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

describe('Phase 3: Browser tools, mem0 extraction/reconciliation, Tunnel, and Relay', () => {
  it('supports all 7 browser_* tools end-to-end against a mock BrowserDriver', async () => {
    const tmp = makeTempDir('browser')
    let currentUrl = 'about:blank'
    let closed = false
    const clicks: string[] = []
    const fills: Array<[string, string]> = []

    const mockPage: BrowserPage = {
      get url() {
        return currentUrl
      },
      async goto(url) {
        currentUrl = url
      },
      async title() {
        return `Title for ${currentUrl}`
      },
      async screenshot(opts) {
        if (opts?.path) {
          const { writeFileSync } = await import('node:fs')
          writeFileSync(opts.path, TINY_PNG)
        }
        return TINY_PNG
      },
      locator(selector) {
        return {
          async click() {
            clicks.push(selector)
          },
          async fill(val) {
            fills.push([selector, val])
          },
          async selectOption() {},
          async hover() {},
          async press() {},
          async innerText() {
            return `inner:${selector}`
          },
          async innerHTML() {
            return `<span>${selector}</span>`
          },
        }
      },
      evaluate: ((script: string) =>
        Promise.resolve(`eval:${script}`)) as unknown as BrowserPage['evaluate'],
      async innerText() {
        return 'A'.repeat(3500)
      },
      async content() {
        return '<html><body>hello</body></html>'
      },
    }

    const mockDriver: BrowserDriver = {
      async launch() {
        return {
          async newContext() {
            return {
              pages: [mockPage],
              async newPage() {
                return mockPage
              },
              async close() {},
            }
          },
          async close() {
            closed = true
          },
        }
      },
    }

    const store = new BrowserSessionStore({
      screenshotsDir: path.join(tmp, 'shots'),
      driver: mockDriver,
    })
    cleanups.push(() => store.stop())

    const registry = new ToolRegistry()
    for (const t of createBrowserTools(store)) registry.register(t)

    const openRes = await registry.invoke('1', 'browser_open', { url: 'https://example.com' })
    expect(openRes.is_error).toBe(false)
    const idMatch = /session_id=([0-9a-f]+)/.exec(openRes.content)
    expect(idMatch).not.toBeNull()
    const sessionId = idMatch![1]!

    const listRes = await registry.invoke('2', 'browser_list_sessions', {})
    expect(listRes.content).toContain(sessionId)
    expect(listRes.content).toContain('https://example.com')

    const shotRes = await registry.invoke('3', 'browser_screenshot', {
      session_id: sessionId,
      filename: '../evil/shot.png',
    })
    expect(shotRes.is_error).toBe(false)
    expect(existsSync(path.join(tmp, 'shots', 'shot.png'))).toBe(true)

    const clickRes = await registry.invoke('4', 'browser_action', {
      session_id: sessionId,
      action: 'click',
      selector: '#submit',
    })
    expect(clickRes.is_error).toBe(false)
    expect(clicks).toEqual(['#submit'])

    const fillRes = await registry.invoke('5', 'browser_action', {
      session_id: sessionId,
      action: 'fill',
      selector: '#name',
      value: 'Alice',
    })
    expect(fillRes.is_error).toBe(false)
    expect(fills).toEqual([['#name', 'Alice']])

    const evalRes = await registry.invoke('6', 'browser_action', {
      session_id: sessionId,
      action: 'evaluate',
      script: '1 + 1',
    })
    expect(evalRes.content).toBe('eval:1 + 1')

    const page1 = await registry.invoke('7', 'browser_get_content', {
      session_id: sessionId,
      start: 0,
    })
    expect(page1.content).toContain('3500')
    const page2 = await registry.invoke('8', 'browser_get_content', {
      session_id: sessionId,
      start: 3000,
    })
    expect(page2.content.length).toBe(500)

    const viewRes = await registry.invoke('9', 'browser_view', { session_id: sessionId })
    expect(viewRes.is_error).toBe(false)
    expect(viewRes.content_blocks?.some((b) => b['type'] === 'image')).toBe(true)

    const closeRes = await registry.invoke('10', 'browser_close', { session_id: sessionId })
    expect(closeRes.is_error).toBe(false)
    expect(closed).toBe(true)
    const emptyList = await registry.invoke('11', 'browser_list_sessions', {})
    expect(store.all()).toHaveLength(0)
    expect(emptyList.content.length).toBeGreaterThan(0)
  })

  it('reconciles ADD, UPDATE, DELETE, and NONE facts during mem0 infer write and supports manage/query tools', async () => {
    const store = new InMemoryMemoryStore()
    let phase = 0
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req: LLMCompleteRequest) => {
        phase += 1
        // The prompts follow the runtime locale; tell the calls apart by payload.
        let userPayload: { existing?: Array<{ id: string; content: string }> } = {}
        try {
          userPayload = JSON.parse(String(req.messages[0]?.content ?? '{}')) as typeof userPayload
        } catch {
          // Plain-text fact extraction input
        }
        if (Array.isArray(userPayload.existing)) {
          const existingCoffee = userPayload.existing.find((e) => e.content.includes('latte'))
          const existingCity = userPayload.existing.find((e) => e.content.includes('Beijing'))
          return JSON.stringify({
            ops: [
              ...(existingCoffee
                ? [
                    {
                      action: 'UPDATE',
                      id: existingCoffee.id,
                      content: 'User drinks espresso daily',
                    },
                  ]
                : []),
              ...(existingCity ? [{ action: 'DELETE', id: existingCity.id }] : []),
              {
                action: 'ADD',
                content: 'User prefers dark themes',
                category: 'preference',
                tags: ['ui'],
              },
              { action: 'NONE' },
            ],
          })
        }
        // The second fact overlaps the stored "lives in Beijing" memory, so the
        // store finds it as a candidate to reconcile (rarity-weighted scoring
        // no longer pairs memories that only share a common word).
        return '```json\n["User drinks espresso daily", "User moved out of Beijing", "User prefers dark themes"]\n```'
      }),
    )

    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder(), extractor: brain })
    await memory.init()
    cleanups.push(() => memory.close())

    const coffee = await memory.write('User drinks latte daily', {
      category: 'preference',
      tags: ['coffee'],
    })
    const city = await memory.write('User lives in Beijing', {
      category: 'fact',
    })
    expect(coffee.ids).toHaveLength(1)
    expect(city.ids).toHaveLength(1)

    const res = await memory.write(
      'User drinks espresso instead of latte, moved out, and likes dark mode.',
      {
        infer: true,
      },
    )
    expect(res.status).toBe('stored')
    expect(res.updatedIds).toContain(coffee.ids[0])
    expect(res.deletedIds).toContain(city.ids[0])

    const updatedCoffee = await memory.get(coffee.ids[0]!)
    expect(updatedCoffee?.content).toBe('User drinks espresso daily')
    expect(updatedCoffee?.tags).toContain('coffee')
    // Reconciliation removes a contradicted memory with the default soft
    // archive, so it stays recoverable but is no longer an active record.
    expect(await memory.get(city.ids[0]!)).toMatchObject({ status: 'archived' })
    expect((await memory.list()).map((record) => record.id)).not.toContain(city.ids[0])

    const tools = new ToolRegistry()
    for (const t of createMemoryTools(memory)) tools.register(t)
    const assoc = await tools.invoke('m1', 'manage_memory', {
      action: 'associate',
      memory_id: coffee.ids[0],
      tags: ['morning'],
    })
    expect(assoc.is_error).toBe(false)

    const queried = await tools.invoke('m2', 'query_memory', {
      query: 'espresso',
      tags: ['morning'],
      limit: 5,
    })
    expect(queried.is_error).toBe(false)
    expect(queried.content).toContain('#coffee')
    expect(queried.content).toContain('#morning')
    expect(phase).toBeGreaterThanOrEqual(2)
  })
})
