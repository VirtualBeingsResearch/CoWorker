import { readFileSync, readdirSync } from 'node:fs'
import { expect, it } from 'vitest'

const src = new URL('../src/', import.meta.url)

function read(path: string) {
  return readFileSync(new URL(path, src), 'utf8')
}

const files = readdirSync(src, { recursive: true, encoding: 'utf8' })
const componentCss = files.filter((file) => file.endsWith('.module.css'))
const pluginCss = new URL('../../dsh-plugin/src/client/', src)
const pluginModules = readdirSync(pluginCss, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.module.css'))
  .map((file) => `../../dsh-plugin/src/client/${file.replaceAll('\\', '/')}`)
const webControls = [
  '../../../web/src/status-controls.css',
  '../../../web/src/admin/attention/attention-controls.css',
  '../../../web/src/admin/styles/actions.css',
  '../../../web/src/admin/styles/form-controls.css',
]
const guardedCss = [...componentCss, ...pluginModules, ...webControls]

function rules(source: string) {
  const stack: string[] = []
  const result: { selector: string; body: string; media: string[] }[] = []
  const blocks = source.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{|([^{}]*)\}/g)
  for (const [, start, end] of blocks) {
    if (start !== undefined) stack.push(start.trim())
    else {
      const selector = stack.pop()
      if (selector && !selector.startsWith('@'))
        result.push({ selector, body: end ?? '', media: [...stack] })
    }
  }
  return result
}

it('defines the same semantic aliases for standalone Web and the DSH slot', () => {
  const names = (css: string) =>
    [...css.matchAll(/(--cw-alias-[\w-]+)\s*:/g)].map((match) => match[1]).sort()
  expect(names(read('styles/web.css'))).toEqual(names(read('styles/dsh-host.css')))
  const web = read('styles/web.css')
  const [, dark = ''] = web.split("[data-cw-color='dark']")
  const palettes = [...web.matchAll(/--cw-alias-[\w-]+:\s*var\((--cw-palette-[\w-]+)\)/g)]
  expect(palettes.length).toBeGreaterThan(0)
  for (const [, token] of palettes) expect(dark).toContain(`${token}:`)
})

it('keeps component colors and theme selectors in the token layer', () => {
  expect(componentCss.length).toBeGreaterThan(0)
  for (const file of guardedCss) {
    expect(read(file), file).not.toMatch(
      /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|oklch)\(|\[data-cw-(?:theme|color)[=\]]|prefers-color-scheme/i,
    )
  }
})

it('uses the shared radius scale', () => {
  for (const file of guardedCss) {
    for (const { body, selector } of rules(read(file))) {
      for (const [, radius = ''] of body.matchAll(
        /border(?:-(?:start|end)-(?:start|end))?-radius\s*:\s*([^;]+)/g,
      )) {
        expect(radius.trim(), `${file}: ${selector}`).toMatch(
          /^(?:0|inherit|(?:50|100)%|999px|calc\(.+\)|var\(--cw-radius-(?:xs|sm|md|lg|xl|panel)\))$/,
        )
      }
    }
  }
})

it('keeps circles and pills round', () => {
  for (const file of guardedCss) {
    for (const { body, selector } of rules(read(file))) {
      if (/border-radius\s*:\s*(?:(?:50|100)%|999px)\s*;/.test(body)) {
        expect(body, `${file}: ${selector}`).toMatch(/corner-shape\s*:\s*round/)
      }
    }
  }
})

it('uses hairlines for neutral outlines', () => {
  for (const file of guardedCss) {
    for (const { body, selector } of rules(read(file))) {
      for (const [, declaration = ''] of body.matchAll(/\bborder(?:-[\w-]+)?\s*:\s*([^;]+)/g)) {
        if (declaration.includes('solid') && /--cw-alias-(?:card-)?border/.test(declaration)) {
          expect(declaration, `${file}: ${selector}`).toContain('var(--cw-hairline-width)')
        }
      }
    }
  }
})

it('uses elevation without adding a redundant neutral border', () => {
  for (const file of guardedCss) {
    for (const { body, selector } of rules(read(file))) {
      if (/box-shadow\s*:\s*var\(--cw-elevation-/.test(body)) {
        expect(body, `${file}: ${selector}`).toMatch(/\bborder\s*:\s*0\s*;/)
      }
    }
  }
})

it('gates hover styles on hover-capable devices', () => {
  for (const file of guardedCss) {
    for (const { selector, media } of rules(read(file))) {
      if (selector.includes(':hover')) {
        expect(media.join(' '), `${file}: ${selector}`).toMatch(/@media\s*\(hover:\s*hover\)/)
      }
    }
  }
})

it('limits component font weights to 500', () => {
  for (const file of guardedCss) {
    for (const { body, selector } of rules(read(file))) {
      for (const [, weight] of body.matchAll(/font-weight\s*:\s*(\d+|bold(?:er)?)\b/g)) {
        expect(Number(weight), `${file}: ${selector}`).toBeLessThanOrEqual(500)
      }
    }
  }
})

it('keeps primitive and hook modules independent of patterns and product code', () => {
  for (const file of files.filter((name) => /\.[cm]?tsx?$/.test(name))) {
    const source = read(file)
    expect(source, file).not.toMatch(
      /from\s+['"](?:@coworker\/(?!ui\b)|@virtualbeings\/|[^'"]*\/i18n\/)/,
    )
    if (/^(primitives|hooks)[\\/]/.test(file))
      expect(source, file).not.toMatch(/from\s+['"][^'"]*patterns\//)
  }
})
