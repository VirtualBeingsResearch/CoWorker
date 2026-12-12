/**
 * What the plugin puts before the person in DeepSeek Harness: one entry on the
 * sidebar — the collaboration space — and two main panels behind it, the
 * space and the conversations, with the calls held by neither and going on
 * in both.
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
  askedRoom(): string | undefined
  answeredRoom(): void
}

/** The plugin's client, bundled once, and what it keeps of the chat asked for. */
async function load(): Promise<Plugin> {
  const bundled = await build({
    stdin: {
      contents: `
        export { apply } from './src/client/index.tsx'
        export { askedRoom, answeredRoom } from './src/client/roomRequest.ts'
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

/** What the plugin asked the host to do later that it has not taken back: its own disposal is among them. */
let undo: (() => void) | undefined

/** The plugin applied to a host that keeps what it registers, where it navigates, and what it asks to have done later. */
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
  // The plugin looks every few seconds whether its host is still there; it stops when it is disposed of.
  undo = effects.find((one) => one.label === 'coworker-im: dispose')!.setup() as () => void
  return { registered, selected, effects }
}

const mainOf = (registered: Registration[], key: string): Registration =>
  registered.find((one) => one.slot === 'main' && one.options['key'] === key)!

/** What a main panel shows — the page inside the plugin's own frame — by what it is given. */
const pagePropsOf = (
  panel: Registration,
  props: Record<string, unknown> = {},
): Record<string, unknown> => panel.shown(props).props.children.props

let plugin: Plugin
beforeEach(async () => {
  plugin ??= await load()
})
afterEach(() => {
  plugin?.answeredRoom()
  vi.unstubAllGlobals()
  undo?.()
  undo = undefined
})
afterAll(() => {
  vi.unstubAllGlobals()
})

describe('what the plugin puts before the person', () => {
  it('has one entry on the sidebar, and it is the collaboration space', () => {
    const { registered } = applied(plugin)
    const entries = registered.filter((one) => one.slot === 'sidebar.panellist')
    expect(entries.map((one) => one.options['id'])).toEqual(['coworker-platform'])
    // …in the place the conversations had, and called what the plugin itself is called.
    expect(entries[0]!.options['order']).toBe(40)
    expect((entries[0]!.options['label'] as () => string)()).toBe('title')
  })

  it('calls the entry what the plugin is called, in both languages', () => {
    expect(en.ui.title).toBe('Partner Spaces')
    expect(zh.ui.title).toBe('搭档协作空间')
    expect(en.meta.title).toBe(en.ui.title)
    expect(zh.meta.title).toBe(zh.ui.title)
  })

  it('keeps the conversations as a main panel, with no entry of their own', () => {
    const { registered } = applied(plugin)
    expect(
      registered.filter((one) => one.slot === 'main').map((one) => one.options['key']),
    ).toEqual(['coworker-platform', 'coworker-im'])
    // …and the node's own pages are still the plugin's to configure.
    expect(registered.filter((one) => one.slot === 'plugins.bundle.config')).toHaveLength(1)
  })

  it('gives a chat the space cannot read to the conversations, by its address, and opens them on it', () => {
    const { registered, selected } = applied(plugin)
    const space = pagePropsOf(mainOf(registered, 'coworker-platform')) as {
      openRoom: (uri: string) => void
      openConversations: () => void
    }
    space.openRoom('obj:im:spc_1:room_9')
    expect(selected).toEqual(['coworker-im'])
    expect(plugin.askedRoom()).toBe('room_9')
    // An address that names no chat opens nothing, and asks for nothing.
    selected.length = 0
    space.openRoom('obj:doc:spc_1:doc_1')
    expect(selected).toEqual([])
    expect(plugin.askedRoom()).toBe('room_9')
    // Every other conversation is a row away at the foot of the space's column.
    space.openConversations()
    expect(selected).toEqual(['coworker-im'])
  })

  it('gives the conversations a row of their own back to the collaboration space', () => {
    const { registered, selected } = applied(plugin)
    const talks = pagePropsOf(mainOf(registered, 'coworker-im'), { t: (key: string) => key }) as {
      openSpace: () => void
    }
    // The conversations have no row on the sidebar to be selected while they are open, so they say where they are from.
    talks.openSpace()
    expect(selected).toEqual(['coworker-platform'])
    // …and the row is named after the space, in both languages.
    expect(zh.ui['nav.space']).toBe('协作空间')
    expect(en.ui['nav.space']).toBe('Spaces')
  })

  it('holds the calls itself: the same ones go on in the space and in the conversations, and end when the plugin does', () => {
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() })
    const { registered, effects } = applied(plugin)
    const inSpace = pagePropsOf(mainOf(registered, 'coworker-platform'))['sessions'] as {
      leave(): void
    }
    const inTalks = pagePropsOf(mainOf(registered, 'coworker-im'), { t: (key: string) => key })[
      'sessions'
    ]
    expect(inSpace).toBe(inTalks)
    // Asked of the host for as long as the plugin is: the page being left ends the call, and so does the plugin.
    const done = effects.find((one) => one.label === 'coworker-im: voice')!.setup() as () => void
    expect(window.addEventListener).toHaveBeenCalledWith('pagehide', expect.any(Function))
    const left = vi.spyOn(inSpace, 'leave')
    done()
    expect(left).toHaveBeenCalledTimes(1)
  })
})
