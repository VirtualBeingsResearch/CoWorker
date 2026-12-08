import { readFileSync, readdirSync } from 'node:fs'
import { expect, it } from 'vitest'

const src = new URL('../src/', import.meta.url)

function read(path: string) {
  return readFileSync(new URL(path, src), 'utf8')
}

const files = readdirSync(src, { recursive: true, encoding: 'utf8' })
const componentCss = files.filter((file) => file.endsWith('.module.css'))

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
  for (const file of componentCss) {
    expect(read(file), file).not.toMatch(
      /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|oklch)\(|\[data-cw-(?:theme|color)[=\]]|prefers-color-scheme/i,
    )
  }
})

it('uses the radius scale and keeps circles round', () => {
  for (const file of componentCss) {
    for (const { body } of rules(read(file))) {
      const radius = body.match(/border-radius\s*:\s*([^;]+)/)?.[1]?.trim()
      if (!radius) continue
      expect(radius, file).toMatch(
        /^(?:0|(?:50|100)%|999px|calc\(.+\)|var\(--cw-radius-(?:xs|sm|md|lg|xl|panel)\))$/,
      )
      if (/^(?:50|100)%$|^999px$/.test(radius))
        expect(body, file).toMatch(/corner-shape\s*:\s*round/)
    }
  }
})

it('uses a single hairline or elevation for neutral outlines', () => {
  for (const file of componentCss) {
    for (const { body } of rules(read(file))) {
      for (const [, declaration = ''] of body.matchAll(/\bborder(?:-[\w-]+)?\s*:\s*([^;]+)/g)) {
        if (declaration.includes('solid') && declaration.includes('--cw-alias-border')) {
          expect(declaration, file).toContain('var(--cw-hairline-width)')
        }
      }
      if (/box-shadow\s*:\s*var\(--cw-elevation-/.test(body))
        expect(body, file).toMatch(/\bborder\s*:\s*0\s*;/)
    }
  }
})

it('limits weight and scopes hover to devices with a hover pointer', () => {
  for (const file of componentCss) {
    for (const { selector, body, media } of rules(read(file))) {
      if (selector.includes(':hover'))
        expect(media.join(' '), file).toMatch(/@media\s*\(hover:\s*hover\)/)
      for (const [, weight] of body.matchAll(/font-weight\s*:\s*(\d+)/g))
        expect(Number(weight), file).toBeLessThanOrEqual(500)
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
