/**
 * What the plugin puts before the person in DeepSeek Harness: one entry on the
 * sidebar (`coworker-im`), one main conversations panel, and the bundle config
 * surface for node settings.
 *
 * The plugin's client is bundled as DeepSeek Harness bundles it, with React
 * from the package the host's page is built with, and applied to a host that
 * keeps what it registers.
 */
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import en from '../locale/en.json' with { type: 'json' }
import zh from '../locale/zh.json' with { type: 'json' }

const here = fileURLToPath(new URL('..', import.meta.url))
const requireUi = createRequire(new URL('../../ui/package.json', import.meta.url))

interface Plugin {
  apply(ctx: unknown): void
}

async function load(): Promise<Plugin> {
  const bundled = await build({
    stdin: {
      contents: `
        export { apply } from './src/client/index.tsx'
      `,
      resolveDir: here,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    jsx: 'automatic',
    // The plugin's styles are the host's to place; nothing of them is read here.
    loader: { '.css': 'empty', '.module.css': 'empty' },
    alias: {
      react: requireUi.resolve('react'),
      'react/jsx-runtime': requireUi.resolve('react/jsx-runtime'),
    },
    write: false,
    logLevel: 'silent',
  })
  return import(
    `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0]!.text).toString('base64')}`
  )
}

interface Registration {
  slot: string
  options: Record<string, unknown>
  shown: (props: Record<string, unknown>) => {
    props: { children: { props: Record<string, unknown> } }
  }
}

let undo: (() => void) | undefined

function applied(plugin: Plugin): {
  registered: Registration[]
  selected: (string | null)[]
  effects: { label: string; setup: () => unknown }[]
} {
  const registered: Registration[] = []
  const selected: (string | null)[] = []
  const effects: { label: string; setup: () => unknown }[] = []
  plugin.apply({
    connection: { rpc: { call: async () => ({ ok: true, value: null }) } },
    layout: {
      selectPanel: (id: string | null) => {
        selected.push(id)
      },
    },
    locale: {
      register: () => () => undefined,
      bind: () => (key: string) => key,
      getLocale: () => ({ active: 'en' }),
    },
    effect: (setup: () => unknown, label: string) => {
      effects.push({ label, setup })
    },
    slots: {
      inject: (_name: string, register: () => () => undefined) => register(),
      register: (options: Record<string, unknown>, shown: Registration['shown']) => {
        registered.push({ slot: String(options['name']), options, shown })
        return () => undefined
      },
    },
  })
  undo = effects.find((one) => one.label === 'coworker-im: dispose')!.setup() as () => void
  return { registered, selected, effects }
}

let plugin: Plugin
beforeEach(async () => {
  plugin ??= await load()
})
afterEach(() => {
  vi.unstubAllGlobals()
  undo?.()
  undo = undefined
})
afterAll(() => {
  vi.unstubAllGlobals()
})

describe('what the plugin puts before the person', () => {
  it('has one entry on the sidebar for Coworker IM', () => {
    const { registered } = applied(plugin)
    const entries = registered.filter((one) => one.slot === 'sidebar.panellist')
    expect(entries.map((one) => one.options['id'])).toEqual(['coworker-im'])
    expect(entries[0]!.options['order']).toBe(40)
    expect((entries[0]!.options['label'] as () => string)()).toBe('title')
  })

  it('calls the entry what the plugin is called, in both languages', () => {
    expect(en.ui.title).toBe('Coworker IM')
    expect(zh.ui.title).toBe('搭档 IM')
    expect(en.meta.title).toBe(en.ui.title)
    expect(zh.meta.title).toBe(zh.ui.title)
  })

  it('registers the conversations main panel and bundle settings page', () => {
    const { registered } = applied(plugin)
    expect(
      registered.filter((one) => one.slot === 'main').map((one) => one.options['key']),
    ).toEqual(['coworker-im'])
    expect(registered.filter((one) => one.slot === 'plugins.bundle.config')).toHaveLength(1)
  })
})
